import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime, RuntimeEvent } from "@mira/runtime-api";
import {
  STORAGE_AREA_EXTENSION_POINT,
  type StorageArea,
  type StorageSessionRef,
} from "@mira/storage-api";
import type {
  KvStore,
  StorageCompactResult,
  StoragePruneResult,
  StorageRetentionPolicy,
  Store,
} from "@mira/store-api";
import type { CallerContext, StorageOverview, StorageRun } from "@mira/ui-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CoreRpcRouter,
  MiraConfigStore,
  SessionService,
  StorageService,
  STORAGE_HISTORY_KV_KEY,
  createStorageFs,
  isProtectedStorageRelPath,
  resolveStorageConfig,
} from "../src/index.ts";
import { PINNED_CFT_VERSION } from "../src/browser/cdp-pipe.ts";
import { ProfileManager } from "../src/browser/profile-manager.ts";
import {
  CORE_BINARY_FILENAME,
  coreCurrentLinkPath,
  corePreviousLinkPath,
  coreVersionsDir,
  pendingUpgradeFilePath,
  selectPrunableVersions,
} from "../src/daemon/version-layout.ts";

const tempDirs: string[] = [];
const disposables: Array<() => Promise<void> | void> = [];
const originalMiraHome = process.env.MIRA_HOME;
const originalMiraConfigPath = process.env.MIRA_CONFIG_PATH;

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
  if (originalMiraConfigPath === undefined) {
    delete process.env.MIRA_CONFIG_PATH;
  } else {
    process.env.MIRA_CONFIG_PATH = originalMiraConfigPath;
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const DESKTOP_USER: CallerContext = { kind: "local", surface: "desktop-ui" };
const MOBILE_USER: CallerContext = {
  kind: "remote",
  surface: "mobile-ui",
  platform: "ios",
  deviceId: "dev_phone_1",
};
const CLI_CALLER: CallerContext = { kind: "local", surface: "cli" };
const SURFACELESS_LOCAL: CallerContext = { kind: "local" };
const REMOTE_CHAT: CallerContext = {
  kind: "remote-chat",
  channel: "telegram",
  scopes: "operate",
};

function createMemoryStore(options?: {
  readonly corruptKeys?: Set<string>;
  readonly reclaimable?: () => number;
  readonly onPrune?: (
    nowMs?: number,
    policy?: StorageRetentionPolicy,
  ) => StoragePruneResult;
  readonly onCompact?: (opts?: {
    readonly vacuum?: boolean;
    readonly nowMs?: number;
    readonly prune?: boolean;
    readonly policy?: StorageRetentionPolicy;
  }) => StorageCompactResult;
}): {
  readonly store: Store;
  readonly kvMap: Map<string, unknown>;
  readonly corruptKeys: Set<string>;
} {
  const kvMap = new Map<string, unknown>();
  const corruptKeys = options?.corruptKeys ?? new Set<string>();
  const kv: KvStore = {
    async get<T = unknown>(key: string): Promise<T | undefined> {
      if (corruptKeys.has(key)) return undefined;
      return kvMap.get(key) as T | undefined;
    },
    async set(key: string, value: unknown): Promise<void> {
      corruptKeys.delete(key);
      kvMap.set(key, structuredClone(value));
    },
    async delete(key: string): Promise<boolean> {
      corruptKeys.delete(key);
      return kvMap.delete(key);
    },
    async list(prefix?: string): Promise<readonly string[]> {
      const all = new Set<string>([...kvMap.keys(), ...corruptKeys]);
      return [...all].filter((k) => !prefix || k.startsWith(prefix));
    },
    async listEntries<T = unknown>(prefix?: string) {
      const out: Array<{ readonly key: string; readonly value: T }> = [];
      for (const [k, v] of kvMap.entries()) {
        if (prefix && !k.startsWith(prefix)) continue;
        if (corruptKeys.has(k)) continue;
        out.push({ key: k, value: structuredClone(v) as T });
      }
      return out;
    },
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
    pruneStaleData(nowMs?: number, policy?: StorageRetentionPolicy) {
      if (options?.onPrune) return options.onPrune(nowMs, policy);
      return {
        inboxDeleted: 2,
        agentsDeleted: policy?.subagentSessions.enabled === false ? 0 : 3,
        orphanEventsDeleted: 1,
        subagentSessionsDeleted:
          policy?.subagentSessions.enabled === false ? 0 : 3,
        subagentTranscriptEventsDeleted:
          policy?.subagentTranscripts.enabled === false ? 0 : 4,
        archivedRootEventsPruned:
          policy?.archivedTranscripts.enabled === false ? 0 : 5,
      };
    },
    compactStorage(opts) {
      if (options?.onCompact) return options.onCompact(opts);
      const pruned =
        opts?.prune === false
          ? { inboxDeleted: 0, agentsDeleted: 0, orphanEventsDeleted: 0 }
          : store.pruneStaleData!(opts?.nowMs, opts?.policy);
      return {
        beforeBytes: 2_000_000,
        afterBytes: 1_500_000,
        reclaimedBytes: 500_000,
        vacuumed: opts?.vacuum === true,
        pruned,
      };
    },
    reclaimableBytes() {
      return options?.reclaimable ? options.reclaimable() : 0;
    },
    async close() {},
  };
  return { store, kvMap, corruptKeys };
}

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

async function setupHarness(options?: {
  readonly storeOptions?: Parameters<typeof createMemoryStore>[0];
  readonly contributedAreas?: readonly StorageArea[];
}) {
  const miraHome = makeTempDir("mira-storage-test-");
  process.env.MIRA_HOME = miraHome;
  const configPath = path.join(miraHome, "config.yml");
  fs.writeFileSync(configPath, "language: en\n", "utf8");

  const kernel = createKernel();
  const memStore = createMemoryStore(options?.storeOptions);
  kernel.services.register("store", memStore.store);
  const runtime = createStubRuntime("stub");
  kernel.services.register("runtime", runtime);
  kernel.contributions.add("runtime", runtime, "test");

  const configStore = new MiraConfigStore(configPath);
  kernel.services.register("mira.config.store", configStore);

  if (options?.contributedAreas) {
    for (const area of options.contributedAreas) {
      kernel.contributions.add(STORAGE_AREA_EXTENSION_POINT, area, "test-plugin");
    }
  }

  const sessions = new SessionService(kernel);
  await sessions.hydrateFromStore();
  const router = new CoreRpcRouter(kernel, sessions, undefined, undefined, {
    headless: true,
  });
  await router.waitForHydration();

  disposables.push(async () => {
    await router.dispose();
    await sessions.disposeAll();
  });

  return {
    miraHome,
    configPath,
    configStore,
    kernel,
    store: memStore.store,
    kvMap: memStore.kvMap,
    corruptKeys: memStore.corruptKeys,
    sessions,
    router,
    storage: router.storage as StorageService,
  };
}

function setFileAge(filePath: string, ageMs: number): void {
  const past = new Date(Date.now() - ageMs);
  fs.utimesSync(filePath, past, past);
}

function runGitSync(cwd: string, args: string[]): string {
  return execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
  }).trim();
}

describe("Background event compression", () => {
  async function setup(previousVersion?: string) {
    const compactCalls: Array<boolean | undefined> = [];
    const h = await setupHarness({
      storeOptions: {
        onCompact(opts) {
          compactCalls.push(opts?.vacuum);
          return {
            beforeBytes: 2,
            afterBytes: 1,
            reclaimedBytes: 1,
            vacuumed: true,
            pruned: { inboxDeleted: 0, agentsDeleted: 0, orphanEventsDeleted: 0 },
          };
        },
      },
    });
    if (previousVersion) {
      const dir = path.join(coreVersionsDir(h.miraHome), "old");
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CORE_BINARY_FILENAME), "bin");
      fs.writeFileSync(
        path.join(dir, "version.json"),
        JSON.stringify({ version: previousVersion }),
      );
      fs.symlinkSync(path.join("versions", "old"), corePreviousLinkPath(h.miraHome));
    }
    const steps: boolean[] = [];
    const progress = { looseBytes: 64 * 1024 * 1024 };
    h.store.compressEvents = () => {
      steps.push(steps.length === 2);
      return {
        done: steps.length === 3,
        progress: steps.length / 3,
        savedBytes: 10,
        looseBytes: progress.looseBytes,
      };
    };
    return { h, steps, compactCalls, progress };
  }

  it("runs to the end and compacts once", async () => {
    const { h, steps, compactCalls } = await setup("0.1.18");
    const states: Array<string | undefined> = [];
    h.kernel.events.on("storage.overview.updated", (o) => {
      states.push((o as StorageOverview).compression?.state);
    });
    await Promise.all([
      h.storage.compressEventsInBackground(),
      h.storage.compressEventsInBackground(),
    ]);
    expect(steps).toHaveLength(3);
    expect(compactCalls).toEqual([true]);
    expect(states).toEqual(["running", "running", "done"]);
    h.storage.getOverview({ refresh: true });
    expect((await h.storage.waitForOverviewScan()).compression).toEqual({
      state: "done",
      progress: 1,
      savedBytes: 10,
    });
  });

  it("does nothing while a rollback could land on a build that cannot read the result", async () => {
    const { h, steps, compactCalls } = await setup("0.1.17");
    await h.storage.compressEventsInBackground();
    expect(steps).toEqual([]);
    expect(compactCalls).toEqual([]);
  });

  it("skips the full compaction when little space would return", async () => {
    const { h, steps, compactCalls, progress } = await setup();
    progress.looseBytes = 1024;
    await h.storage.compressEventsInBackground();
    expect(steps).toHaveLength(3);
    expect(compactCalls).toEqual([]);
  });

  it("waits for running sessions before the full compaction", async () => {
    const { h, compactCalls } = await setup();
    const running = vi.spyOn(h.sessions, "hasRunningTurns").mockReturnValue(true);
    void h.storage.compressEventsInBackground();
    await vi.waitFor(() => expect(running).toHaveBeenCalled());
    expect(compactCalls).toEqual([]);
    expect(h.storage.getOverview().compression?.state).toBe("waiting");
  });

  it("compacts anyway when sessions never stop running", async () => {
    const { h, compactCalls } = await setup();
    const start = Date.now();
    const now = vi.spyOn(Date, "now").mockReturnValue(start);
    vi.spyOn(h.sessions, "hasRunningTurns").mockImplementation(() => {
      now.mockReturnValue(start + 31 * 60_000);
      return true;
    });
    await h.storage.compressEventsInBackground();
    now.mockRestore();
    expect(compactCalls).toEqual([true]);
  });
});

describe("StorageFs safety guard (S4, C3)", () => {
  it("refuses symlinked target, symlinked parent, symlinked root, root itself, outside_root, and S1 deny list", async () => {
    const miraHome = makeTempDir("mira-sfs-home-");
    const outsideDir = makeTempDir("mira-sfs-outside-");
    const outsideFile = path.join(outsideDir, "precious.txt");
    fs.writeFileSync(outsideFile, "do not delete", "utf8");

    const areaRoot = path.join(miraHome, "tmp");
    fs.mkdirSync(areaRoot, { recursive: true });

    // 1. Symlink target inside area pointing outside
    const symTarget = path.join(areaRoot, "escape-link");
    fs.symlinkSync(outsideFile, symTarget);

    // 2. Symlinked parent directory inside area pointing outside
    const symParent = path.join(areaRoot, "escape-dir");
    fs.symlinkSync(outsideDir, symParent);

    // 3. Symlinked area root pointing outside
    const symRoot = path.join(miraHome, "sym-area");
    fs.symlinkSync(outsideDir, symRoot);

    // 4. Valid file inside area
    const validFile = path.join(areaRoot, "safe-old.tmp");
    fs.writeFileSync(validFile, "hello world", "utf8");

    // 5. Protected S1 files
    fs.writeFileSync(path.join(miraHome, "config.yml"), "theme: dark\n", "utf8");
    fs.writeFileSync(path.join(miraHome, "secrets.json"), "{}\n", "utf8");
    fs.writeFileSync(path.join(miraHome, "state.sqlite"), "db", "utf8");
    fs.mkdirSync(path.join(miraHome, "memory"), { recursive: true });
    fs.writeFileSync(path.join(miraHome, "memory", "note.md"), "mem", "utf8");
    fs.mkdirSync(path.join(miraHome, "plugins", "p1"), { recursive: true });
    fs.mkdirSync(path.join(miraHome, "worktrees", "wt1"), { recursive: true });
    fs.mkdirSync(path.join(miraHome, "runtimes", "demo", "bin"), { recursive: true });
    fs.writeFileSync(path.join(miraHome, "runtimes", "demo", "bin", "demo"), "bin", "utf8");
    const browserDefault = path.join(
      miraHome,
      "browser",
      "profiles",
      "p1",
      "user-data",
      "Default",
    );
    fs.mkdirSync(browserDefault, { recursive: true });
    fs.writeFileSync(path.join(browserDefault, "Cookies"), "cookie", "utf8");
    fs.writeFileSync(path.join(browserDefault, "Login Data"), "login", "utf8");
    fs.mkdirSync(path.join(browserDefault, "Local Storage"), { recursive: true });
    fs.mkdirSync(path.join(browserDefault, "IndexedDB"), { recursive: true });
    fs.mkdirSync(path.join(browserDefault, "Session Storage"), { recursive: true });
    fs.mkdirSync(path.join(miraHome, "browser", "snapshots", "p1"), { recursive: true });

    const storageFs = createStorageFs({
      miraHome,
      allowedRoots: [areaRoot, symRoot, miraHome],
    });

    // Symlink target
    const rSymTarget = await storageFs.remove(symTarget);
    expect(rSymTarget).toMatchObject({ status: "skipped", reason: "symlink" });
    expect(fs.existsSync(outsideFile)).toBe(true);

    // Symlinked parent
    const rSymParent = await storageFs.remove(path.join(symParent, "precious.txt"));
    expect(rSymParent).toMatchObject({ status: "skipped", reason: "symlink" });
    expect(fs.existsSync(outsideFile)).toBe(true);

    // Symlinked root
    const symRootFs = createStorageFs({ miraHome, allowedRoots: [symRoot] });
    const rSymRoot = await symRootFs.remove(path.join(symRoot, "precious.txt"));
    expect(rSymRoot).toMatchObject({ status: "skipped", reason: "symlink" });
    expect(fs.existsSync(outsideFile)).toBe(true);

    // Refuses removing root itself and outside paths
    const strictFs = createStorageFs({ miraHome, allowedRoots: [areaRoot] });
    expect(await strictFs.remove(areaRoot)).toMatchObject({
      status: "skipped",
      reason: "outside_root",
    });
    expect(await strictFs.remove(outsideFile)).toMatchObject({
      status: "skipped",
      reason: "outside_root",
    });

    // S1 deny list refuses protected files even if miraHome itself were listed
    for (const protectedTarget of [
      path.join(miraHome, "config.yml"),
      path.join(miraHome, "secrets.json"),
      path.join(miraHome, "state.sqlite"),
      path.join(miraHome, "memory", "note.md"),
      path.join(miraHome, "plugins", "p1"),
      path.join(miraHome, "worktrees", "wt1"),
      path.join(miraHome, "runtimes", "demo", "bin", "demo"),
      path.join(browserDefault, "Cookies"),
      path.join(browserDefault, "Login Data"),
      path.join(browserDefault, "Local Storage"),
      path.join(browserDefault, "IndexedDB"),
      path.join(browserDefault, "Session Storage"),
      path.join(miraHome, "browser", "snapshots", "p1"),
    ]) {
      const res = await storageFs.remove(protectedTarget);
      expect(res, `expected ${protectedTarget} to be protected`).toMatchObject({
        status: "skipped",
        reason: "protected",
      });
      expect(fs.existsSync(protectedTarget)).toBe(true);
    }

    // Valid target removed cleanly, and repeated remove returns already_gone (S7)
    const rValid = await strictFs.remove(validFile);
    expect(rValid).toEqual({ status: "removed", freedBytes: 11 });
    expect(fs.existsSync(validFile)).toBe(false);
    expect(await strictFs.remove(validFile)).toEqual({
      status: "skipped",
      reason: "already_gone",
    });

    expect(isProtectedStorageRelPath("config.yml")).toBe(true);
    expect(isProtectedStorageRelPath("tmp/old.txt")).toBe(false);
  });

  it("Item 9: extended deny list blocks sensitive roots and any-depth auth/credentials without blocking legitimate items", async () => {
    const miraHome = makeTempDir("mira-sfs-deny-");
    const blockedPaths = [
      "run/core.json",
      "secrets/keys.bin",
      "secretary/state.json",
      "trust.yml",
      "projects/p1/config.yml",
      "sessions/s1.json",
      "roles/custom.md",
      "agents/a1.json",
      "skills/my-skill/SKILL.md",
      "commands/cmd.md",
      "updates/pending.json",
      "pi/auth.json",
      "runtimes/agy/auth.json",
      "pi/credentials.json",
      "nested/dir/credentials-prod.yml",
    ];
    for (const rel of blockedPaths) {
      expect(isProtectedStorageRelPath(rel), `expected ${rel} blocked`).toBe(true);
      const full = path.join(miraHome, ...rel.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "protected", "utf8");
    }

    const allowedPaths = [
      "tmp/bash-outputs/sess_123/out.txt",
      "runtimes/dim/.install-12345/archive.tgz",
      "pi/sessions/2026-01-01_abc.jsonl",
      "core/versions/0.1.0-old/mira-core",
    ];
    for (const rel of allowedPaths) {
      expect(isProtectedStorageRelPath(rel), `expected ${rel} allowed`).toBe(false);
      const full = path.join(miraHome, ...rel.split("/"));
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, "cleanable", "utf8");
    }

    const wideFs = createStorageFs({ miraHome, allowedRoots: [miraHome] });
    for (const rel of blockedPaths) {
      const full = path.join(miraHome, ...rel.split("/"));
      const res = await wideFs.remove(full);
      expect(res, `expected StorageFs.remove(${rel}) protected`).toMatchObject({
        status: "skipped",
        reason: "protected",
      });
      expect(fs.existsSync(full)).toBe(true);
    }

    const legitFs = createStorageFs({
      miraHome,
      allowedRoots: [
        path.join(miraHome, "tmp"),
        path.join(miraHome, "runtimes"),
        path.join(miraHome, "pi", "sessions"),
        path.join(miraHome, "core", "versions"),
      ],
    });
    for (const rel of [
      "tmp/bash-outputs/sess_123",
      "runtimes/dim/.install-12345",
      "pi/sessions/2026-01-01_abc.jsonl",
      "core/versions/0.1.0-old",
    ]) {
      const full = path.join(miraHome, ...rel.split("/"));
      const res = await legitFs.remove(full);
      expect(res.status, `expected StorageFs.remove(${rel}) to succeed`).toBe("removed");
      expect(fs.existsSync(full)).toBe(false);
    }
  });
});

describe("StorageService core areas, S1-S9, and C1-C11", () => {
  it("C1 + S8: keeps Core current/previous/pending-upgrade versions and recent staging; cleans old versions without mutating on preview", async () => {
    const h = await setupHarness();
    const vRoot = coreVersionsDir(h.miraHome);
    const makeVer = (id: string, installedAt: string) => {
      const dir = path.join(vRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CORE_BINARY_FILENAME), "binary-data", "utf8");
      fs.writeFileSync(
        path.join(dir, "version.json"),
        JSON.stringify({ version: id, installedAt }),
        "utf8",
      );
      return dir;
    };

    const dirCurrent = makeVer("v1.5.0", "2026-05-01T00:00:00.000Z");
    const dirPrev = makeVer("v1.4.0", "2026-04-01T00:00:00.000Z");
    const dirPendingFrom = makeVer("v1.3.0", "2026-03-01T00:00:00.000Z");
    const dirPendingTo = makeVer("v1.6.0", "2026-06-01T00:00:00.000Z");
    const dirOld = makeVer("v1.0.0", "2025-01-01T00:00:00.000Z");

    fs.symlinkSync(dirCurrent, coreCurrentLinkPath(h.miraHome));
    fs.symlinkSync(dirPrev, corePreviousLinkPath(h.miraHome));
    fs.writeFileSync(
      pendingUpgradeFilePath(h.miraHome),
      JSON.stringify({
        from: "v1.3.0",
        to: "v1.6.0",
        startedAt: new Date().toISOString(),
        deadlineMs: Date.now() + 60_000,
      }),
      "utf8",
    );

    const recentStaging = path.join(vRoot, ".staging-recent");
    fs.mkdirSync(recentStaging, { recursive: true });
    fs.writeFileSync(path.join(recentStaging, "part"), "1234", "utf8");

    const oldStaging = path.join(vRoot, ".staging-old");
    fs.mkdirSync(oldStaging, { recursive: true });
    fs.writeFileSync(path.join(oldStaging, "part"), "123456", "utf8");
    setFileAge(oldStaging, 3 * 24 * 60 * 60 * 1000);

    // S8: Preview mutates nothing
    const preview = await h.storage.preview({ categories: ["core.versions"] });
    expect(preview.requiresPermanentConfirmation).toBe(false);
    const cat = preview.categories[0]!;
    expect(cat.items.map((i) => i.id).sort()).toEqual([".staging-old", "v1.0.0"]);
    const keptById = new Map(cat.kept.map((k) => [k.id, k.reason]));
    expect(keptById.get("v1.5.0")).toBe("current_version");
    expect(keptById.get("v1.4.0")).toBe("previous_version");
    expect(keptById.get("v1.3.0")).toBe("pending_upgrade");
    expect(keptById.get("v1.6.0")).toBe("pending_upgrade");
    expect(keptById.get(".staging-recent")).toBe("too_recent");
    expect(fs.existsSync(dirOld)).toBe(true);
    expect(fs.existsSync(oldStaging)).toBe(true);

    // Clean removes only old version & old staging
    const run = h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    const done = await h.storage.waitForActiveRun();
    expect(done?.id).toBe(run.id);
    expect(done?.state).toBe("done");
    expect(done?.removed).toBe(2);
    expect(fs.existsSync(dirOld)).toBe(false);
    expect(fs.existsSync(oldStaging)).toBe(false);
    expect(fs.existsSync(dirCurrent)).toBe(true);
    expect(fs.existsSync(dirPrev)).toBe(true);
    expect(fs.existsSync(dirPendingFrom)).toBe(true);
    expect(fs.existsSync(dirPendingTo)).toBe(true);
    expect(fs.existsSync(recentStaging)).toBe(true);
  });

  it("C1: managed runtime leftovers, browser caches/engines, tmp, and logs obey S1 rules", async () => {
    const h = await setupHarness();

    // Managed runtimes: bin kept, recent .install-* kept, old .install-* & .bin-old-* cleaned
    const rtDir = path.join(h.miraHome, "runtimes", "demo");
    const binDir = path.join(rtDir, "bin");
    const recentInstall = path.join(rtDir, ".install-new");
    const oldInstall = path.join(rtDir, ".install-old");
    const oldBackup = path.join(rtDir, ".bin-old-1");
    for (const d of [binDir, recentInstall, oldInstall, oldBackup]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "f"), "12345", "utf8");
    }
    setFileAge(oldInstall, 2 * 24 * 60 * 60 * 1000);
    setFileAge(oldBackup, 2 * 24 * 60 * 60 * 1000);

    // Browser: idle profile cache cleaned; logins/downloads/screenshots/snapshots kept; old engine cleaned; active engine kept
    const profDefault = path.join(
      h.miraHome,
      "browser",
      "profiles",
      "prof1",
      "user-data",
      "Default",
    );
    fs.mkdirSync(path.join(profDefault, "Cache"), { recursive: true });
    fs.writeFileSync(path.join(profDefault, "Cache", "entry"), "cachedata", "utf8");
    fs.writeFileSync(path.join(profDefault, "Cookies"), "secret-cookie", "utf8");
    fs.writeFileSync(path.join(profDefault, "Login Data"), "secret-login", "utf8");
    fs.mkdirSync(path.join(h.miraHome, "browser", "downloads"), { recursive: true });
    fs.writeFileSync(path.join(h.miraHome, "browser", "downloads", "a.pdf"), "pdf", "utf8");
    fs.mkdirSync(path.join(h.miraHome, "browser", "screenshots"), { recursive: true });
    fs.writeFileSync(path.join(h.miraHome, "browser", "screenshots", "s.png"), "png", "utf8");
    fs.mkdirSync(path.join(h.miraHome, "browser", "snapshots", "prof1"), { recursive: true });
    fs.writeFileSync(path.join(h.miraHome, "browser", "snapshots", "prof1", "s.json"), "{}", "utf8");

    const activeEngine = path.join(h.miraHome, "browser", "chrome", PINNED_CFT_VERSION);
    const oldEngine = path.join(h.miraHome, "browser", "chrome", "100.0.0.0");
    fs.mkdirSync(activeEngine, { recursive: true });
    fs.writeFileSync(path.join(activeEngine, "chrome"), "bin", "utf8");
    fs.mkdirSync(oldEngine, { recursive: true });
    fs.writeFileSync(path.join(oldEngine, "chrome"), "oldbin", "utf8");

    // Logs: active core.out.log kept, old rotated log cleaned
    const logsDir = path.join(h.miraHome, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const activeLog = path.join(logsDir, "core.out.log");
    const oldLog = path.join(logsDir, "core.2025-01-01.log");
    fs.writeFileSync(activeLog, "live", "utf8");
    fs.writeFileSync(oldLog, "old-log-data", "utf8");
    setFileAge(activeLog, 60 * 24 * 60 * 60 * 1000); // even if old mtime, active core.out.log is kept!
    setFileAge(oldLog, 60 * 24 * 60 * 60 * 1000);

    // Tmp: old file cleaned, recent file kept
    const tmpDir = path.join(h.miraHome, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const oldTmp = path.join(tmpDir, "old.tmp");
    const newTmp = path.join(tmpDir, "new.tmp");
    fs.writeFileSync(oldTmp, "oldtmp", "utf8");
    fs.writeFileSync(newTmp, "newtmp", "utf8");
    setFileAge(oldTmp, 40 * 24 * 60 * 60 * 1000);

    const preview = await h.storage.preview({
      categories: [
        "runtimes.leftovers",
        "browser.cache",
        "browser.engines",
        "logs.files",
        "tmp.files",
      ],
      olderThanDays: 30,
    });
    expect(preview.requiresPermanentConfirmation).toBe(false);

    h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    const done = await h.storage.waitForActiveRun();
    expect(done?.state).toBe("done");
    expect(done?.failed).toBe(0);

    // Cleaned
    expect(fs.existsSync(oldInstall)).toBe(false);
    expect(fs.existsSync(oldBackup)).toBe(false);
    expect(fs.existsSync(path.join(profDefault, "Cache"))).toBe(false);
    expect(fs.existsSync(oldEngine)).toBe(false);
    expect(fs.existsSync(oldLog)).toBe(false);
    expect(fs.existsSync(oldTmp)).toBe(false);

    // Kept (S1)
    expect(fs.existsSync(binDir)).toBe(true);
    expect(fs.existsSync(recentInstall)).toBe(true);
    expect(fs.existsSync(path.join(profDefault, "Cookies"))).toBe(true);
    expect(fs.existsSync(path.join(profDefault, "Login Data"))).toBe(true);
    expect(fs.existsSync(path.join(h.miraHome, "browser", "downloads", "a.pdf"))).toBe(true);
    expect(fs.existsSync(path.join(h.miraHome, "browser", "screenshots", "s.png"))).toBe(true);
    expect(fs.existsSync(path.join(h.miraHome, "browser", "snapshots", "prof1", "s.json"))).toBe(true);
    expect(fs.existsSync(activeEngine)).toBe(true);
    expect(fs.existsSync(activeLog)).toBe(true);
    expect(fs.existsSync(newTmp)).toBe(true);
  });

  it("C1 + C2: keeps pinned/running/waiting/open_todos/undelivered sessions and re-checks state synchronously when changed between preview and clean", async () => {
    const h = await setupHarness();
    const cwd = makeTempDir("mira-sess-cwd-");
    const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;

    const createOldArchived = async (title: string) => {
      const s = await h.sessions.createSession({ cwd });
      await h.sessions.updateSession(s.id, { title });
      await h.sessions.archiveSession(s.id, { force: true });
      // Age timestamps for test via internal session map
      const internal = (
        h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
      ).sessions.get(s.id)!;
      internal.archivedAt = oldMs;
      internal.lastActiveAt = oldMs;
      internal.createdAt = oldMs;
      return s.id;
    };

    const sSafe = await createOldArchived("Safe Archived");
    const sPinned = await createOldArchived("Pinned Archived");
    await h.sessions.updateSession(sPinned, { pinned: true });

    const sPinnedDescParent = await createOldArchived("Parent With Pinned Child");
    const childOfParent = await h.sessions.createSession({
      cwd,
      metadata: { parentSessionId: sPinnedDescParent },
    });
    await h.sessions.updateSession(childOfParent.id, { pinned: true });

    const sOpenTodos = await createOldArchived("Has Open Todos");
    const internalTodos = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(sOpenTodos)!;
    internalTodos.openTodos = 2;

    const sWaiting = await createOldArchived("Waiting Outcome");
    const internalWait = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(sWaiting)!;
    internalWait.outcome = { state: "needs_user", summary: "waiting", updatedAt: oldMs };

    const sRunning = await createOldArchived("Running Archived");
    const internalRunning = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(sRunning)!;
    internalRunning.status = "running";

    const sQueued = await createOldArchived("Queued Prompt Archived");
    const internalQueued = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(sQueued)!;
    internalQueued.queuedPrompts = [{ id: "q1", text: "queued", createdAt: oldMs }];

    const sPendingReminder = await createOldArchived("Pending Reminder Archived");
    const automationsSvc = h.kernel.services.tryGet<{
      hasPendingReminder?(sessionId: string): boolean;
    }>("automations");
    if (automationsSvc) {
      automationsSvc.hasPendingReminder = (id: string) => id === sPendingReminder;
    } else {
      h.kernel.services.register(
        "automations",
        { hasPendingReminder: (id: string) => id === sPendingReminder },
        "test",
      );
    }

    const sUnattendedBlocked = await createOldArchived("Unattended Blocked Archived");
    const unattendedSvc = h.kernel.services.tryGet<{
      hasPendingAttentionForSession?(sessionId: string): boolean;
    }>("unattended");
    if (unattendedSvc) {
      unattendedSvc.hasPendingAttentionForSession = (id: string) =>
        id === sUnattendedBlocked;
    } else {
      h.kernel.services.register(
        "unattended",
        {
          hasPendingAttentionForSession: (id: string) =>
            id === sUnattendedBlocked,
        },
        "test",
      );
    }

    const sUndelivered = await createOldArchived("Patch Ready Isolation Archived");
    const listAgentsSpy = vi.spyOn(h.router.agents, "listAgents").mockReturnValue([
      {
        id: "ag_undelivered_iso",
        parentSessionId: sUndelivered,
        childSessionId: undefined,
        status: "expired",
        endedAt: oldMs,
        isolation: { status: "patch_ready", worktreePath: "/tmp/wt" },
      },
    ] as never);

    const sChangesBeforeClean = await createOldArchived("Becomes Pinned After Preview");
    const sUnarchivedBeforeClean = await createOldArchived("Unarchived After Preview");

    try {
      const preview = await h.storage.preview({
        categories: ["sessions.archived"],
        olderThanDays: 30,
      });
      expect(preview.requiresPermanentConfirmation).toBe(true);
      const cat = preview.categories[0]!;
      const previewIds = new Set(cat.items.map((i) => i.id));
      expect(previewIds.has(sSafe)).toBe(true);
      expect(previewIds.has(sChangesBeforeClean)).toBe(true);
      expect(previewIds.has(sUnarchivedBeforeClean)).toBe(true);
      for (const protectedId of [
        sPinned,
        sPinnedDescParent,
        sOpenTodos,
        sWaiting,
        sRunning,
        sQueued,
        sPendingReminder,
        sUnattendedBlocked,
        sUndelivered,
      ]) {
        expect(previewIds.has(protectedId)).toBe(false);
      }

      // S1 items kept in preview
      const keptMap = new Map(cat.kept.map((k) => [k.id, k.reason]));
      expect(keptMap.get(sPinned)).toBe("pinned");
      expect(keptMap.get(sPinnedDescParent)).toBe("pinned");
      expect(keptMap.get(sOpenTodos)).toBe("open_todos");
      expect(keptMap.get(sWaiting)).toBe("waiting");
      expect(keptMap.get(sRunning)).toBe("running");
      expect(keptMap.get(sQueued)).toBe("waiting");
      expect(keptMap.get(sPendingReminder)).toBe("waiting");
      expect(keptMap.get(sUnattendedBlocked)).toBe("waiting");
      expect(keptMap.get(sUndelivered)).toBe("undelivered");

      // C2: Mutate state AFTER preview and BEFORE clean
      await h.sessions.updateSession(sChangesBeforeClean, { pinned: true });
      h.sessions.unarchiveSession(sUnarchivedBeforeClean);

      // Also create a BRAND NEW old archived session after preview -> S2 fixed plan must NOT delete it!
      const sCreatedAfterPreview = await createOldArchived("Created After Preview");

      h.storage.startClean({
        planId: preview.planId,
        confirmPermanent: true,
        caller: DESKTOP_USER,
      });
      const done = await h.storage.waitForActiveRun();
      expect(done?.state).toBe("done");
      expect(done?.removed).toBe(1);
      expect(done?.skipped).toBe(2);

      // Only sSafe deleted; mutated, post-preview, and all S1-protected sessions intact
      expect(h.sessions.getSession(sSafe)).toBeUndefined();
      expect(h.sessions.getSession(sChangesBeforeClean)).toBeDefined();
      expect(h.sessions.getSession(sUnarchivedBeforeClean)).toBeDefined();
      expect(h.sessions.getSession(sCreatedAfterPreview)).toBeDefined();
      expect(h.sessions.getSession(sPinned)).toBeDefined();
      expect(h.sessions.getSession(sPinnedDescParent)).toBeDefined();
      expect(h.sessions.getSession(sOpenTodos)).toBeDefined();
      expect(h.sessions.getSession(sWaiting)).toBeDefined();
      expect(h.sessions.getSession(sRunning)).toBeDefined();
      expect(h.sessions.getSession(sQueued)).toBeDefined();
      expect(h.sessions.getSession(sPendingReminder)).toBeDefined();
      expect(h.sessions.getSession(sUnattendedBlocked)).toBeDefined();
      expect(h.sessions.getSession(sUndelivered)).toBeDefined();
    } finally {
      listAgentsSpy.mockRestore();
    }
  });

  it("C1 + C2: worktrees with dirty/untracked/unpushed/locked/in_use are kept in preview and clean, and becoming dirty before clean skips removal", async () => {
    const h = await setupHarness();
    const repoRoot = makeTempDir("mira-wt-repo-");
    const remoteDir = makeTempDir("mira-wt-remote-");
    runGitSync(remoteDir, ["init", "--bare", "-b", "main"]);
    runGitSync(repoRoot, ["init", "-b", "main"]);
    runGitSync(repoRoot, ["config", "user.email", "t@example.com"]);
    runGitSync(repoRoot, ["config", "user.name", "T"]);
    fs.writeFileSync(path.join(repoRoot, "README.md"), "# hi\n", "utf8");
    runGitSync(repoRoot, ["add", "README.md"]);
    runGitSync(repoRoot, ["commit", "-m", "init"]);
    runGitSync(repoRoot, ["remote", "add", "origin", remoteDir]);
    runGitSync(repoRoot, ["push", "-u", "origin", "main"]);
    runGitSync(repoRoot, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);

    const managedBase = path.join(h.miraHome, "worktrees", path.basename(repoRoot));
    fs.mkdirSync(managedBase, { recursive: true });

    const wtClean = path.join(managedBase, "wt-clean");
    const wtDirty = path.join(managedBase, "wt-dirty");
    const wtUntracked = path.join(managedBase, "wt-untracked");
    const wtUnpushed = path.join(managedBase, "wt-unpushed");
    const wtLocked = path.join(managedBase, "wt-locked");
    const wtBecomesDirty = path.join(managedBase, "wt-becomes-dirty");

    for (const [wtPath, br] of [
      [wtClean, "feat/clean"],
      [wtDirty, "feat/dirty"],
      [wtUntracked, "feat/untracked"],
      [wtUnpushed, "feat/unpushed"],
      [wtLocked, "feat/locked"],
      [wtBecomesDirty, "feat/becomes-dirty"],
    ] as const) {
      runGitSync(repoRoot, ["worktree", "add", "-b", br, wtPath, "main"]);
    }

    // Dirty
    fs.writeFileSync(path.join(wtDirty, "README.md"), "modified\n", "utf8");
    // Untracked
    fs.writeFileSync(path.join(wtUntracked, "untracked.txt"), "new\n", "utf8");
    // Unpushed commit
    fs.writeFileSync(path.join(wtUnpushed, "committed.txt"), "x\n", "utf8");
    runGitSync(wtUnpushed, ["add", "committed.txt"]);
    runGitSync(wtUnpushed, ["commit", "-m", "unpushed"]);
    // Locked
    runGitSync(repoRoot, ["worktree", "lock", wtLocked]);

    const preview = await h.storage.preview({ categories: ["worktrees.unused"] });
    const cat = preview.categories[0]!;
    const itemPaths = new Set(cat.items.map((i) => fs.realpathSync(i.id)));
    expect(itemPaths.has(fs.realpathSync(wtClean))).toBe(true);
    expect(itemPaths.has(fs.realpathSync(wtBecomesDirty))).toBe(true);

    const keptReasons = new Map(
      cat.kept.map((k) => [fs.realpathSync(k.id), k.reason]),
    );
    expect(keptReasons.get(fs.realpathSync(wtDirty))).toBe("dirty");
    expect(keptReasons.get(fs.realpathSync(wtUntracked))).toBe("untracked");
    expect(keptReasons.get(fs.realpathSync(wtUnpushed))).toBe("unpushed");
    expect(keptReasons.get(fs.realpathSync(wtLocked))).toBe("locked");

    // C2: wtBecomesDirty gets modified after preview
    fs.writeFileSync(path.join(wtBecomesDirty, "README.md"), "dirty now\n", "utf8");

    h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    const done = await h.storage.waitForActiveRun();
    expect(done?.state).toBe("done");
    expect(done?.removed).toBe(1);
    expect(done?.skipped).toBe(1);

    expect(fs.existsSync(wtClean)).toBe(false);
    expect(fs.existsSync(wtBecomesDirty)).toBe(true);
    expect(fs.existsSync(wtDirty)).toBe(true);
    expect(fs.existsSync(wtUntracked)).toBe(true);
    expect(fs.existsSync(wtUnpushed)).toBe(true);
    expect(fs.existsSync(wtLocked)).toBe(true);
  });

  it("S5, S6 & C6: non-user callers get awaiting_confirmation for content categories, cannot confirm, and cannot loosen policy via policy.set, config.set, or config.unset", async () => {
    const h = await setupHarness();
    const cwd = makeTempDir("mira-auth-cwd-");
    const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;
    const s = await h.sessions.createSession({ cwd });
    await h.sessions.updateSession(s.id, { title: "Old Archived" });
    await h.sessions.archiveSession(s.id, { force: true });
    const internal = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(s.id)!;
    internal.archivedAt = oldMs;
    internal.lastActiveAt = oldMs;
    internal.createdAt = oldMs;

    // 1. CLI caller gets awaiting_confirmation even with confirmPermanent: true
    const p1 = await h.storage.preview({ categories: ["sessions.archived"] });
    const run1 = (await h.router.dispatch(
      "storage.clean",
      { planId: p1.planId, confirmPermanent: true },
      CLI_CALLER,
    )) as StorageRun;
    expect(run1.state).toBe("awaiting_confirmation");
    expect(run1.olderThanDays).toBe(30);
    expect(run1.estimatedBytes).toBe(0);
    expect(run1.pendingItems?.length).toBe(1);
    expect(run1.pendingItems?.[0]?.categoryId).toBe("sessions.archived");
    expect(h.sessions.getSession(s.id)).toBeDefined();

    // Concurrent clean while awaiting_confirmation rejects with STORAGE_RUN_ACTIVE
    const pConcurrent = await h.storage.preview({ categories: ["tmp.files"] });
    await expect(
      h.router.dispatch("storage.clean", { planId: pConcurrent.planId }, CLI_CALLER),
    ).rejects.toMatchObject({ code: "STORAGE_RUN_ACTIVE" });

    // 2. CLI, agent (invokerSessionId), remote-chat, and surfaceless local CANNOT confirm
    for (const [caller, extra] of [
      [CLI_CALLER, {}],
      [DESKTOP_USER, { invokerSessionId: "agent_sess_1" }],
      [REMOTE_CHAT, {}],
      [SURFACELESS_LOCAL, {}],
    ] as const) {
      await expect(
        h.router.dispatch("storage.confirm", { runId: run1.id, ...extra }, caller),
      ).rejects.toThrow();
    }
    expect(h.sessions.getSession(s.id)).toBeDefined();

    // 3. Anyone can cancel, and pendingItems is dropped on cancel
    const cancelled = (await h.router.dispatch(
      "storage.cancel",
      { runId: run1.id },
      CLI_CALLER,
    )) as StorageRun;
    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.pendingItems).toBeUndefined();

    // 4. Desktop UI without confirmPermanent=true is rejected (S5)
    const p2 = await h.storage.preview({ categories: ["sessions.archived"] });
    await expect(
      h.router.dispatch(
        "storage.clean",
        { planId: p2.planId, confirmPermanent: false },
        DESKTOP_USER,
      ),
    ).rejects.toThrow(/confirmPermanent/);

    // 5. Mobile UI CAN confirm an awaiting_confirmation run (S6), dropping pendingItems once started
    const run2 = (await h.router.dispatch(
      "storage.clean",
      { planId: p2.planId },
      REMOTE_CHAT,
    )) as StorageRun;
    expect(run2.state).toBe("awaiting_confirmation");
    expect(run2.pendingItems?.length).toBe(1);
    const confirmed = (await h.router.dispatch(
      "storage.confirm",
      { runId: run2.id },
      MOBILE_USER,
    )) as StorageRun;
    expect(confirmed.state).toBe("running");
    expect(confirmed.pendingItems).toBeUndefined();
    const finished = await h.storage.waitForActiveRun();
    expect(finished?.state).toBe("done");
    expect(finished?.pendingItems).toBeUndefined();
    expect(h.sessions.getSession(s.id)).toBeUndefined();

    // 6. Policy safety: making it SAFER is open to CLI/agents; loosening is user-only (including config.set & config.unset!)
    const safer = (await h.router.dispatch(
      "storage.policy.set",
      { subagentSessions: { enabled: false, days: 30 } },
      CLI_CALLER,
    )) as { subagentSessions: { enabled: boolean; days: number } };
    expect(safer.subagentSessions).toEqual({ enabled: false, days: 30 });

    // CLI cannot re-enable or shorten days via storage.policy.set
    await expect(
      h.router.dispatch(
        "storage.policy.set",
        { subagentSessions: { enabled: true } },
        CLI_CALLER,
      ),
    ).rejects.toThrow();
    await expect(
      h.router.dispatch(
        "storage.policy.set",
        { subagentSessions: { days: 7 } },
        CLI_CALLER,
      ),
    ).rejects.toThrow();

    // No bypass via config.set or config.unset!
    await expect(
      h.router.dispatch(
        "config.set",
        { key: "storage.retention.subagentSessions.enabled", value: true },
        CLI_CALLER,
      ),
    ).rejects.toThrow();
    await expect(
      h.router.dispatch(
        "config.set",
        { key: "storage.retention.subagentSessions.days", value: 5 },
        CLI_CALLER,
      ),
    ).rejects.toThrow();
    await expect(
      h.router.dispatch(
        "config.unset",
        { key: "storage.retention.subagentSessions.enabled" },
        CLI_CALLER,
      ),
    ).rejects.toThrow();
    await expect(
      h.router.dispatch(
        "config.unset",
        { key: "storage" },
        CLI_CALLER,
      ),
    ).rejects.toThrow();

    // Project scope override is rejected (global-only)
    await expect(
      h.router.dispatch(
        "config.set",
        {
          key: "storage.retention.subagentSessions.days",
          value: 1,
          scope: "project",
          cwd,
        },
        DESKTOP_USER,
      ),
    ).rejects.toThrow();

    // Desktop UI CAN loosen the policy
    const loosened = (await h.router.dispatch(
      "storage.policy.set",
      { subagentSessions: { enabled: true, days: 7 } },
      DESKTOP_USER,
    )) as { subagentSessions: { enabled: boolean; days: number } };
    expect(loosened.subagentSessions).toEqual({ enabled: true, days: 7 });
    expect(resolveStorageConfig(h.configStore.read().storage).retention.subagentSessions).toEqual({
      enabled: true,
      days: 7,
    });
  });

  it("Kernel contributed area + C3/C4/C5/C7 + S3 corrupt session record + no double-counting in other", async () => {
    const releasedRefs: StorageSessionRef[] = [];
    let failOnceId = "";
    let fakeRoot = "";

    const fakeArea: StorageArea = {
      id: "fake-runtime",
      label: { en: "Fake Runtime", zh: "模拟运行时" },
      get roots() {
        return [fakeRoot];
      },
      async usage(ctx) {
        return { bytes: await ctx.fs.size(fakeRoot, ctx.signal) };
      },
      async sessionBytes(ref, ctx) {
        return ctx.fs.size(path.join(fakeRoot, `${ref.runtimeSessionId}.jsonl`), ctx.signal);
      },
      async releaseSession(ref, ctx) {
        if (ctx.sessionState(ref) !== "unreferenced") {
          return { status: "skipped", reason: "has_session" };
        }
        releasedRefs.push(ref);
        return ctx.fs.remove(path.join(fakeRoot, `${ref.runtimeSessionId}.jsonl`));
      },
      categories: [
        {
          id: "fake.orphans",
          label: { en: "Fake orphan runtime files", zh: "孤立运行时文件" },
          description: { en: "Test orphan files", zh: "测试孤立文件" },
          content: true,
          ageApplies: false,
          async scan(ctx) {
            const items = [];
            const kept = [];
            for (const name of fs.readdirSync(fakeRoot)) {
              if (!name.endsWith(".jsonl")) continue;
              const sid = name.slice(0, -".jsonl".length);
              const full = path.join(fakeRoot, name);
              const bytes = await ctx.fs.size(full, ctx.signal);
              const state = ctx.sessionState({
                runtimeId: "stub",
                runtimeSessionId: sid,
              });
              if (state === "unreferenced") {
                items.push({ id: name, label: name, bytes });
              } else {
                kept.push({
                  id: name,
                  label: name,
                  bytes,
                  reason: state === "unknown" ? ("unknown" as const) : ("has_session" as const),
                });
              }
            }
            return { items, kept };
          },
          async remove(itemId, ctx) {
            if (itemId === failOnceId) {
              throw new Error("Simulated disk I/O failure");
            }
            const sid = itemId.slice(0, -".jsonl".length);
            const state = ctx.sessionState({
              runtimeId: "stub",
              runtimeSessionId: sid,
            });
            if (state !== "unreferenced") {
              return {
                status: "skipped",
                reason: state === "unknown" ? "unknown" : "has_session",
              };
            }
            return ctx.fs.remove(path.join(fakeRoot, itemId));
          },
        },
      ],
    };

    const h = await setupHarness({ contributedAreas: [fakeArea] });
    fakeRoot = path.join(h.miraHome, "fake-rt-data");
    fs.mkdirSync(fakeRoot, { recursive: true });
    // Put an unaccounted file in MIRA_HOME so `other` is non-zero
    fs.writeFileSync(path.join(h.miraHome, "misc.dat"), "1234567890", "utf8");

    const cwd = makeTempDir("mira-contrib-cwd-");
    const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;

    // Session A: will be deleted; has a distinct runtimeSessionId
    const sA = await h.sessions.createSession({ cwd });
    await h.sessions.updateSession(sA.id, { title: "To Delete" });
    await h.sessions.archiveSession(sA.id, { force: true });
    const intA = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(sA.id)!;
    intA.runtimeSessionId = "custom-rt-A";
    intA.archivedAt = oldMs;
    intA.lastActiveAt = oldMs;
    intA.createdAt = oldMs;
    fs.writeFileSync(path.join(fakeRoot, "custom-rt-A.jsonl"), "A".repeat(100), "utf8");

    // Session B: remaining session whose runtimeSessionId differs from id (C7!)
    const sB = await h.sessions.createSession({ cwd });
    await h.sessions.updateSession(sB.id, { title: "Remaining B" });
    const intB = (
      h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions.get(sB.id)!;
    intB.runtimeSessionId = "forked-rt-B";
    fs.writeFileSync(path.join(fakeRoot, "forked-rt-B.jsonl"), "B".repeat(200), "utf8");

    // Orphan files for C4 (one fails, one succeeds)
    fs.writeFileSync(path.join(fakeRoot, "orphan-fail.jsonl"), "F".repeat(50), "utf8");
    fs.writeFileSync(path.join(fakeRoot, "orphan-ok.jsonl"), "O".repeat(60), "utf8");

    // 1. Overview accounts for fake-runtime + other WITHOUT double counting
    h.storage.getOverview({ refresh: true });
    const overview: StorageOverview = await h.storage.waitForOverviewScan();
    const fakeAreaView = overview.areas.find((a) => a.id === "fake-runtime");
    const otherAreaView = overview.areas.find((a) => a.id === "other");
    expect(fakeAreaView?.bytes).toBe(100 + 200 + 50 + 60);
    // `other` includes config.yml + misc.dat, NOT fake-rt-data (410 bytes)
    expect(otherAreaView?.bytes).toBeGreaterThanOrEqual(10);
    const sumAreas = overview.areas.reduce((acc, a) => acc + (a.bytes ?? 0), 0);
    expect(overview.totalBytes).toBe(sumAreas);

    // 2. Preview of sessions.archived includes sessionBytes from contributed area
    const archPreview = await h.storage.preview({ categories: ["sessions.archived"] });
    const archItem = archPreview.categories[0]!.items.find((i) => i.id === sA.id);
    expect(archItem?.bytes).toBe(100);

    // 3. Deleting sA calls releaseSession for custom-rt-A and leaves forked-rt-B intact (C7)
    h.storage.startClean({
      planId: archPreview.planId,
      confirmPermanent: true,
      caller: DESKTOP_USER,
    });
    const archRun = await h.storage.waitForActiveRun();
    expect(archRun?.state).toBe("done");
    expect(archRun?.freedBytes).toBe(100);
    expect(releasedRefs).toContainEqual({
      runtimeId: "stub",
      runtimeSessionId: "custom-rt-A",
    });
    expect(fs.existsSync(path.join(fakeRoot, "custom-rt-A.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(fakeRoot, "forked-rt-B.jsonl"))).toBe(true);

    // 4. C4: One failing item does not abort the rest
    failOnceId = "orphan-fail.jsonl";
    const orphanPreview = await h.storage.preview({ categories: ["fake.orphans"] });
    expect(orphanPreview.categories[0]!.items.map((i) => i.id).sort()).toEqual([
      "orphan-fail.jsonl",
      "orphan-ok.jsonl",
    ]);
    // forked-rt-B is kept as has_session
    expect(
      orphanPreview.categories[0]!.kept.find((k) => k.id === "forked-rt-B.jsonl")
        ?.reason,
    ).toBe("has_session");

    h.storage.startClean({
      planId: orphanPreview.planId,
      confirmPermanent: true,
      caller: DESKTOP_USER,
    });
    const orphanRun = await h.storage.waitForActiveRun();
    expect(orphanRun?.state).toBe("done");
    expect(orphanRun?.removed).toBe(1);
    expect(orphanRun?.failed).toBe(1);
    expect(fs.existsSync(path.join(fakeRoot, "orphan-ok.jsonl"))).toBe(false);
    expect(fs.existsSync(path.join(fakeRoot, "orphan-fail.jsonl"))).toBe(true);
    expect(fs.existsSync(path.join(fakeRoot, "forked-rt-B.jsonl"))).toBe(true);

    // Verify sessionState also protects live runtimeSession.ref and rollbackUndo.previousRuntimeRef
    intB.runtimeSession = {
      ref: { runtimeId: "stub", sessionId: "live-handle-B" },
      async prompt() {},
      async abort() {},
      onEvent: () => () => {},
      async dispose() {},
    };
    intB.rollbackUndo = {
      token: "tok",
      fromSeq: 1,
      events: [],
      checkpoints: [],
      hasActivity: true,
      keepOnNextPrompt: false,
      previousRuntimeRef: { runtimeId: "stub", runtimeSessionId: "undo-prev-B" },
    };
    expect(
      h.sessions.getSessionStateForStorage({
        runtimeId: "stub",
        runtimeSessionId: "forked-rt-B",
      }),
    ).toBe("referenced");
    expect(
      h.sessions.getSessionStateForStorage({
        runtimeId: "stub",
        runtimeSessionId: "live-handle-B",
      }),
    ).toBe("referenced");
    expect(
      h.sessions.getSessionStateForStorage({
        runtimeId: "stub",
        runtimeSessionId: "undo-prev-B",
      }),
    ).toBe("referenced");
    expect(
      h.sessions.getSessionStateForStorage({
        runtimeId: "stub",
        runtimeSessionId: "never-existed",
      }),
    ).toBe("unreferenced");

    // 5. S3: Corrupt persisted session record => sessionState returns 'unknown', all runtime files kept!
    failOnceId = "";
    h.corruptKeys.add("session:corrupted-record");
    const corruptPreview = await h.storage.preview({ categories: ["fake.orphans"] });
    expect(corruptPreview.categories[0]!.items).toEqual([]);
    expect(
      corruptPreview.categories[0]!.kept.every((k) => k.reason === "unknown"),
    ).toBe(true);
  });

  it("S9, C5, C8, C9 & C11: database.compact uses prune:false, policy propagates to prune/compact, history records automatic runs & recovers interrupted runs, overview scan does not block event loop", async () => {
    const compactCalls: Array<Record<string, unknown>> = [];
    const prunePolicies: Array<StorageRetentionPolicy | undefined> = [];
    const h = await setupHarness({
      storeOptions: {
        reclaimable: () => 250_000,
        onPrune(_now, policy) {
          prunePolicies.push(policy);
          return {
            inboxDeleted: 1,
            agentsDeleted: policy?.subagentSessions.enabled ? 2 : 0,
            orphanEventsDeleted: 0,
            subagentSessionsDeleted: policy?.subagentSessions.enabled ? 2 : 0,
          };
        },
        onCompact(opts) {
          compactCalls.push({ ...(opts ?? {}) });
          const pruned =
            opts?.prune === false
              ? { inboxDeleted: 0, agentsDeleted: 0, orphanEventsDeleted: 0 }
              : {
                  inboxDeleted: 1,
                  agentsDeleted: opts?.policy?.subagentSessions.enabled ? 2 : 0,
                  orphanEventsDeleted: 0,
                };
          return {
            beforeBytes: 1_000_000,
            afterBytes: 750_000,
            reclaimedBytes: 250_000,
            vacuumed: opts?.vacuum === true,
            pruned,
          };
        },
      },
    });

    // S9: Storage page database.compact MUST call compactStorage with prune: false
    const dbPreview = await h.storage.preview({ categories: ["database.compact"] });
    expect(dbPreview.itemCount).toBe(1);
    expect(dbPreview.bytes).toBe(250_000);
    h.storage.startClean({ planId: dbPreview.planId, caller: CLI_CALLER });
    const dbDone = await h.storage.waitForActiveRun();
    expect(dbDone?.state).toBe("done");
    expect(dbDone?.freedBytes).toBe(250_000);
    expect(compactCalls[0]?.prune).toBe(false);

    // C8 + C9: Disable subagentSessions, run scheduled prune + db.compact + worktree prune -> all pass policy & record history
    await h.router.dispatch(
      "storage.policy.set",
      { subagentSessions: { enabled: false } },
      CLI_CALLER,
    );
    const pruned = h.storage.runScheduledPrune();
    expect(pruned?.subagentSessionsDeleted).toBe(0);
    expect(prunePolicies[0]?.subagentSessions.enabled).toBe(false);

    await h.router.dispatch("db.compact", { vacuum: false }, CLI_CALLER);
    expect(compactCalls[1]?.prune).toBe(true);
    expect(
      (compactCalls[1]?.policy as StorageRetentionPolicy | undefined)
        ?.subagentSessions.enabled,
    ).toBe(false);

    h.storage.recordScheduledWorktreePrune({
      dryRun: false,
      scanned: 3,
      removed: 1,
      retained: 2,
      prunedRepos: [],
      items: [],
    });

    const hist = h.storage.getHistory();
    const autoPruneRun = hist.runs.find(
      (r) => r.trigger === "automatic" && r.counts?.inboxDeleted === 1,
    );
    expect(autoPruneRun).toBeDefined();
    expect(autoPruneRun?.olderThanDays).toBeUndefined();
    expect(hist.runs.some((r) => r.trigger === "automatic" && r.counts?.worktreesRemoved === 1)).toBe(true);
    expect(hist.runs.some((r) => r.trigger === "compact")).toBe(true);

    // Check fixedRules IDs match contract
    const pol = h.storage.getPolicy();
    expect(pol.fixedRules.map((r) => r.id)).toEqual([
      "deliveredInbox",
      "orphanData",
      "activityLogs",
      "automationSeen",
    ]);

    // C5: Startup hydration marks runs left 'running' as 'interrupted' and 'awaiting_confirmation' as 'cancelled' (dropping pendingItems)
    await h.store.kv.set("storage:history", [
      {
        id: "run_crash_1",
        trigger: "manual",
        state: "running",
        startedAt: Date.now() - 5000,
        total: 5,
        processed: 2,
        removed: 2,
        skipped: 0,
        failed: 0,
        freedBytes: 100,
        estimatedBytes: 500,
        requiresPermanentConfirmation: false,
        categories: [],
        issues: [],
      },
      {
        id: "run_awaiting_crash_1",
        trigger: "manual",
        state: "awaiting_confirmation",
        startedAt: Date.now() - 4000,
        total: 1,
        processed: 0,
        removed: 0,
        skipped: 0,
        failed: 0,
        freedBytes: 0,
        estimatedBytes: 100,
        olderThanDays: 30,
        requiresPermanentConfirmation: true,
        pendingItems: [
          { categoryId: "sessions.archived", label: "Secret Title", bytes: 100 },
        ],
        categories: [],
        issues: [],
      },
    ]);
    await h.storage.hydrateFromStore();
    const recovered = h.storage.getRun("run_crash_1");
    expect(recovered.state).toBe("interrupted");
    expect(recovered.finishedAt).toBeDefined();
    const recoveredAwaiting = h.storage.getRun("run_awaiting_crash_1");
    expect(recoveredAwaiting.state).toBe("cancelled");
    expect(recoveredAwaiting.finishedAt).toBeDefined();
    expect(recoveredAwaiting.pendingItems).toBeUndefined();

    // C11: Overview scan returns immediately (scanning: true) and does not block the event loop
    const bigTmp = path.join(h.miraHome, "tmp", "many");
    fs.mkdirSync(bigTmp, { recursive: true });
    for (let i = 0; i < 300; i++) {
      fs.writeFileSync(path.join(bigTmp, `f-${i}.txt`), "payload", "utf8");
    }
    let timerFiredDuringScan = false;
    const immediate = h.storage.getOverview({ refresh: true });
    expect(immediate.scanning).toBe(true);
    const timerPromise = new Promise<void>((resolve) => {
      setTimeout(() => {
        timerFiredDuringScan = true;
        resolve();
      }, 0);
    });
    const [finalOverview] = await Promise.all([
      h.storage.waitForOverviewScan(),
      timerPromise,
    ]);
    expect(timerFiredDuringScan).toBe(true);
    expect(finalOverview.scanning).toBe(false);
    expect(finalOverview.scannedAt).not.toBeNull();
  });

  it("C1: finished subagent sessions only clean terminal agents without active/patch_ready isolation or pinned/busy ancestors", async () => {
    const h = await setupHarness();
    const cwd = makeTempDir("mira-subagent-cwd-");
    const oldMs = Date.now() - 45 * 24 * 60 * 60 * 1000;

    const parentNormal = await h.sessions.createSession({ cwd });
    const parentPinned = await h.sessions.createSession({ cwd });
    await h.sessions.updateSession(parentPinned.id, { pinned: true });

    const makeChild = async (parentId: string, title: string) => {
      const child = await h.sessions.createSession({
        cwd,
        metadata: { parentSessionId: parentId },
      });
      await h.sessions.updateSession(child.id, { title });
      const internal = (
        h.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
      ).sessions.get(child.id)!;
      internal.lastActiveAt = oldMs;
      internal.createdAt = oldMs;
      return child.id;
    };

    const subTerminalClean = await makeChild(parentNormal.id, "Terminal Clean");
    const subPatchReady = await makeChild(parentNormal.id, "Patch Ready Iso");
    const subContinuable = await makeChild(parentNormal.id, "Continuable Idle");
    const subPinnedAncestor = await makeChild(parentPinned.id, "Pinned Ancestor");

    // Register fake agent records via agents service map/spy
    vi.spyOn(h.router.agents, "listAgents").mockReturnValue([
      {
        id: "ag_term",
        parentSessionId: parentNormal.id,
        childSessionId: subTerminalClean,
        status: "expired",
        endedAt: oldMs,
      },
      {
        id: "ag_iso",
        parentSessionId: parentNormal.id,
        childSessionId: subPatchReady,
        status: "expired",
        endedAt: oldMs,
        isolation: { status: "patch_ready", worktreePath: "/tmp/wt" },
      },
      {
        id: "ag_idle",
        parentSessionId: parentNormal.id,
        childSessionId: subContinuable,
        status: "idle",
        endedAt: oldMs,
      },
      {
        id: "ag_pinned",
        parentSessionId: parentPinned.id,
        childSessionId: subPinnedAncestor,
        status: "killed",
        endedAt: oldMs,
      },
    ] as never);

    const preview = await h.storage.preview({
      categories: ["sessions.subagents"],
      olderThanDays: 30,
    });
    expect(preview.requiresPermanentConfirmation).toBe(true);
    const cat = preview.categories[0]!;
    expect(cat.items.map((i) => i.id)).toEqual([subTerminalClean]);
    const keptMap = new Map(cat.kept.map((k) => [k.id, k.reason]));
    expect(keptMap.get(subPatchReady)).toBe("undelivered");
    expect(keptMap.get(subContinuable)).toBe("in_use");
    expect(keptMap.get(subPinnedAncestor)).toBe("pinned");

    h.storage.startClean({
      planId: preview.planId,
      confirmPermanent: true,
      caller: DESKTOP_USER,
    });
    const done = await h.storage.waitForActiveRun();
    expect(done?.state).toBe("done");
    expect(done?.removed).toBe(1);
    expect(h.sessions.getSession(subTerminalClean)).toBeUndefined();
    expect(h.sessions.getSession(subPatchReady)).toBeDefined();
    expect(h.sessions.getSession(subContinuable)).toBeDefined();
    expect(h.sessions.getSession(subPinnedAncestor)).toBeDefined();
  });

  it("rejects expired plans with STORAGE_PLAN_EXPIRED and cancels awaiting_confirmation runs when their plan expires", async () => {
    vi.useFakeTimers();
    try {
      const h = await setupHarness();
      const preview = await h.storage.preview({ categories: ["tmp.files"] });
      vi.advanceTimersByTime(16 * 60 * 1000);
      expect(() =>
        h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER }),
      ).toThrow(/not found or has expired|expired/);
      try {
        h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
      } catch (err) {
        expect((err as { code?: string }).code).toBe("STORAGE_PLAN_EXPIRED");
      }

      // awaiting_confirmation run expires -> becomes cancelled and drops pendingItems
      const permPreview = await h.storage.preview({
        categories: ["sessions.archived"],
      });
      const awaiting = h.storage.startClean({
        planId: permPreview.planId,
        caller: CLI_CALLER,
      });
      expect(awaiting.state).toBe("awaiting_confirmation");
      expect(awaiting.pendingItems).toBeDefined();

      vi.advanceTimersByTime(16 * 60 * 1000);
      const afterExpiry = h.storage.getRun(awaiting.id);
      expect(afterExpiry.state).toBe("cancelled");
      expect(afterExpiry.pendingItems).toBeUndefined();
      expect(afterExpiry.finishedAt).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("Item 1: ignores tmp/ and logs/ in an unrelated MIRA_CONFIG_PATH directory", async () => {
    const realHome = makeTempDir("mira-item1-home-");
    const unrelatedDir = makeTempDir("mira-item1-cfg-");
    const unrelatedConfig = path.join(unrelatedDir, "config.yml");
    fs.writeFileSync(unrelatedConfig, "language: en\n", "utf8");

    // Populate unrelated directory with old tmp/ and logs/
    const unrelatedTmp = path.join(unrelatedDir, "tmp", "unrelated.tmp");
    const unrelatedLog = path.join(unrelatedDir, "logs", "unrelated.log");
    fs.mkdirSync(path.dirname(unrelatedTmp), { recursive: true });
    fs.mkdirSync(path.dirname(unrelatedLog), { recursive: true });
    fs.writeFileSync(unrelatedTmp, "U".repeat(500), "utf8");
    fs.writeFileSync(unrelatedLog, "L".repeat(700), "utf8");
    setFileAge(unrelatedTmp, 45 * 24 * 60 * 60 * 1000);
    setFileAge(unrelatedLog, 45 * 24 * 60 * 60 * 1000);

    // Populate real MIRA_HOME with its own old tmp/ and logs/
    const realTmp = path.join(realHome, "tmp", "real.tmp");
    const realLog = path.join(realHome, "logs", "real.log");
    fs.mkdirSync(path.dirname(realTmp), { recursive: true });
    fs.mkdirSync(path.dirname(realLog), { recursive: true });
    fs.writeFileSync(realTmp, "R".repeat(120), "utf8");
    fs.writeFileSync(realLog, "G".repeat(180), "utf8");
    setFileAge(realTmp, 45 * 24 * 60 * 60 * 1000);
    setFileAge(realLog, 45 * 24 * 60 * 60 * 1000);

    process.env.MIRA_HOME = realHome;
    process.env.MIRA_CONFIG_PATH = unrelatedConfig;

    const kernel = createKernel();
    const memStore = createMemoryStore();
    kernel.services.register("store", memStore.store);
    const runtime = createStubRuntime("stub");
    kernel.services.register("runtime", runtime);
    kernel.contributions.add("runtime", runtime, "test");
    const configStore = new MiraConfigStore(unrelatedConfig);
    kernel.services.register("mira.config.store", configStore);
    const sessions = new SessionService(kernel);
    await sessions.hydrateFromStore();
    const router = new CoreRpcRouter(kernel, sessions, undefined, undefined, {
      headless: true,
    });
    await router.waitForHydration();
    disposables.push(async () => {
      await router.dispose();
      await sessions.disposeAll();
    });

    // Test both router.storage and fallback StorageService constructor without explicit miraHome
    const fallbackStorage = new StorageService({
      kernel,
      sessions,
      configStore,
      configService: router.configService,
    });
    disposables.push(() => fallbackStorage.dispose());

    for (const svc of [router.storage, fallbackStorage]) {
      svc.getOverview({ refresh: true });
      const overview = await svc.waitForOverviewScan();
      const tmpArea = overview.areas.find((a) => a.id === "tmp");
      const logsArea = overview.areas.find((a) => a.id === "logs");
      expect(tmpArea?.bytes).toBe(120);
      expect(logsArea?.bytes).toBe(180);

      const preview = await svc.preview({
        categories: ["tmp.files", "logs.files"],
        olderThanDays: 1,
      });
      const tmpCat = preview.categories.find((c) => c.id === "tmp.files")!;
      const logsCat = preview.categories.find((c) => c.id === "logs.files")!;
      expect(tmpCat.items.map((i) => i.id)).toEqual(["real.tmp"]);
      expect(logsCat.items.map((i) => i.id)).toEqual(["real.log"]);
      expect(tmpCat.kept.map((k) => k.id)).not.toContain("unrelated.tmp");
      expect(logsCat.kept.map((k) => k.id)).not.toContain("unrelated.log");
    }

    expect(fs.existsSync(unrelatedTmp)).toBe(true);
    expect(fs.existsSync(unrelatedLog)).toBe(true);
  });

  it("Item 5: tmp.files and logs.files use recursive tree max mtime and split tmp/bash-outputs per session with traversal checks", async () => {
    const h = await setupHarness();
    const cwd = makeTempDir("mira-item5-cwd-");
    const oldMs = 45 * 24 * 60 * 60 * 1000;

    // 1. Directory with old mtime on parent but fresh nested child -> must be kept as too_recent
    const tmpDir = path.join(h.miraHome, "tmp");
    const nestedFreshDir = path.join(tmpDir, "old-dir-fresh-child");
    const nestedSub = path.join(nestedFreshDir, "deep");
    fs.mkdirSync(nestedSub, { recursive: true });
    const freshChild = path.join(nestedSub, "fresh.txt");
    fs.writeFileSync(freshChild, "fresh-data", "utf8");
    setFileAge(nestedSub, oldMs);
    setFileAge(nestedFreshDir, oldMs);

    // Directory that becomes fresh between preview and clean -> remove re-check must skip
    const dirTouchedLater = path.join(tmpDir, "dir-touched-later");
    fs.mkdirSync(dirTouchedLater, { recursive: true });
    const oldInner = path.join(dirTouchedLater, "old.txt");
    fs.writeFileSync(oldInner, "old-data", "utf8");
    setFileAge(oldInner, oldMs);
    setFileAge(dirTouchedLater, oldMs);

    // Logs directory with old parent and fresh nested file -> must be kept
    const logsDir = path.join(h.miraHome, "logs");
    const logSubdir = path.join(logsDir, "archive-dir");
    fs.mkdirSync(logSubdir, { recursive: true });
    fs.writeFileSync(path.join(logSubdir, "active.log"), "recent-log", "utf8");
    setFileAge(logSubdir, oldMs);

    // 2. tmp/bash-outputs per-session directories
    const liveSess = await h.sessions.createSession({ cwd });
    const persistedOnlyId = "sess_persisted_only_item5";
    await h.store.kv.set(`session:${persistedOnlyId}`, {
      id: persistedOnlyId,
      runtimeId: "stub",
      cwd,
      createdAt: Date.now() - oldMs,
      lastActiveAt: Date.now() - oldMs,
      status: "idle",
      archived: false,
      pinned: false,
    });
    const deadOldId = "sess_dead_old_item5";
    const deadRecentId = "sess_dead_recent_item5";

    const bashOutRoot = path.join(tmpDir, "bash-outputs");
    const mkBashOut = (id: string, makeOld: boolean) => {
      const dir = path.join(bashOutRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      const outFile = path.join(dir, "cmd.log");
      fs.writeFileSync(outFile, `output-${id}`, "utf8");
      if (makeOld) {
        setFileAge(outFile, oldMs);
        setFileAge(dir, oldMs);
      }
      return dir;
    };
    const liveOutDir = mkBashOut(liveSess.id, true);
    const persistedOutDir = mkBashOut(persistedOnlyId, true);
    const deadOldOutDir = mkBashOut(deadOldId, true);
    const deadRecentOutDir = mkBashOut(deadRecentId, false);
    setFileAge(bashOutRoot, oldMs);

    const preview = await h.storage.preview({
      categories: ["tmp.files", "logs.files"],
      olderThanDays: 1,
    });
    const tmpCat = preview.categories.find((c) => c.id === "tmp.files")!;
    const logsCat = preview.categories.find((c) => c.id === "logs.files")!;

    // Must never list bash-outputs as a single item
    expect(tmpCat.items.map((i) => i.id)).not.toContain("bash-outputs");
    expect(tmpCat.items.map((i) => i.id).sort()).toEqual([
      `bash-outputs/${deadOldId}`,
      "dir-touched-later",
    ]);

    const tmpKept = new Map(tmpCat.kept.map((k) => [k.id, k.reason]));
    expect(tmpKept.get("old-dir-fresh-child")).toBe("too_recent");
    expect(tmpKept.get(`bash-outputs/${liveSess.id}`)).toBe("in_use");
    expect(tmpKept.get(`bash-outputs/${persistedOnlyId}`)).toBe("in_use");
    expect(tmpKept.get(`bash-outputs/${deadRecentId}`)).toBe("too_recent");

    // Logs subdir with fresh child is kept (in_use because < 5min active log window)
    expect(logsCat.items.map((i) => i.id)).not.toContain("archive-dir");
    expect(logsCat.kept.some((k) => k.id === "archive-dir")).toBe(true);

    // Touch a file inside dir-touched-later AFTER preview and BEFORE clean
    fs.writeFileSync(path.join(dirTouchedLater, "just-written.txt"), "new", "utf8");

    h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    const done = await h.storage.waitForActiveRun();
    expect(done?.state).toBe("done");
    expect(done?.removed).toBe(1);
    expect(done?.skipped).toBe(1);
    expect(done?.issues[0]).toMatchObject({
      categoryId: "tmp.files",
      label: "dir-touched-later",
      outcome: "skipped",
      reason: "too_recent",
    });

    // Only deadOldOutDir was removed; container & all other dirs remain
    expect(fs.existsSync(deadOldOutDir)).toBe(false);
    expect(fs.existsSync(bashOutRoot)).toBe(true);
    expect(fs.existsSync(liveOutDir)).toBe(true);
    expect(fs.existsSync(persistedOutDir)).toBe(true);
    expect(fs.existsSync(deadRecentOutDir)).toBe(true);
    expect(fs.existsSync(nestedFreshDir)).toBe(true);
    expect(fs.existsSync(dirTouchedLater)).toBe(true);

    // Path traversal & whole-container removal checks on tmp.files.remove()
    const coreAreas = (
      h.storage as unknown as {
        resolveAllAreas: () => { entries: Array<{ area: StorageArea }> };
        buildAreaContext: (
          area: StorageArea,
          now: number,
          olderThanMs: number,
          signal: AbortSignal,
        ) => unknown;
      }
    );
    const tmpArea = coreAreas.resolveAllAreas().entries.find((e) => e.area.id === "tmp")!.area;
    const tmpFilesCat = tmpArea.categories.find((c) => c.id === "tmp.files")!;
    const ctx = coreAreas.buildAreaContext(tmpArea, Date.now(), 0, new AbortController().signal);
    expect(await tmpFilesCat.remove("bash-outputs", ctx as never)).toMatchObject({
      status: "skipped",
      reason: "protected",
    });
    for (const badId of [
      "bash-outputs/..",
      "bash-outputs/../other",
      "bash-outputs/a/b",
      "../config.yml",
      "bash-outputs/bad\\name",
    ]) {
      expect(
        await tmpFilesCat.remove(badId, ctx as never),
        `expected ${badId} to be rejected`,
      ).toMatchObject({
        status: "skipped",
        reason: "outside_root",
      });
    }
  });

  it("Item 6: throwing before executeRun loop records visible failure, releases active slot, and allows the next clean", async () => {
    const h = await setupHarness();
    const tmpFile = path.join(h.miraHome, "tmp", "item6.tmp");
    fs.mkdirSync(path.dirname(tmpFile), { recursive: true });
    fs.writeFileSync(tmpFile, "payload", "utf8");
    setFileAge(tmpFile, 45 * 24 * 60 * 60 * 1000);

    const preview1 = await h.storage.preview({
      categories: ["tmp.files"],
      olderThanDays: 1,
    });
    expect(preview1.itemCount).toBe(1);

    const events: StorageRun[] = [];
    const unsub = h.kernel.events.on("storage.run.updated", (ev) => {
      events.push(ev as StorageRun);
    });
    disposables.push(unsub);

    const spy = vi
      .spyOn(h.sessions, "checkPersistedSessionsHealthy")
      .mockRejectedValueOnce(new Error("boom before loop"));

    const run1 = h.storage.startClean({ planId: preview1.planId, caller: CLI_CALLER });
    const failedRun = await h.storage.waitForActiveRun();
    spy.mockRestore();

    expect(failedRun?.id).toBe(run1.id);
    expect(failedRun?.state).toBe("done");
    expect(failedRun?.finishedAt).toBeDefined();
    expect(failedRun?.failed).toBeGreaterThanOrEqual(1);
    expect(failedRun?.issues).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          outcome: "failed",
          reason: "boom before loop",
        }),
      ]),
    );
    expect(events.some((e) => e.id === run1.id && e.state === "done" && e.failed >= 1)).toBe(true);
    expect(fs.existsSync(tmpFile)).toBe(true);

    // Active slot must be released so the next preview + clean works immediately
    const preview2 = await h.storage.preview({
      categories: ["tmp.files"],
      olderThanDays: 1,
    });
    h.storage.startClean({ planId: preview2.planId, caller: CLI_CALLER });
    const done2 = await h.storage.waitForActiveRun();
    expect(done2?.state).toBe("done");
    expect(done2?.removed).toBe(1);
    expect(done2?.failed).toBe(0);
    expect(fs.existsSync(tmpFile)).toBe(false);
  });

  it("Item 7: excludes Service Worker caches, treats missing browser service as busy, and treats unreadable/corrupt lease lock as busy", async () => {
    const h = await setupHarness();
    const profDefault = path.join(
      h.miraHome,
      "browser",
      "profiles",
      "prof_sw",
      "user-data",
      "Default",
    );
    const cacheDir = path.join(profDefault, "Cache");
    const swCache = path.join(profDefault, "Service Worker", "CacheStorage");
    const swScript = path.join(profDefault, "Service Worker", "ScriptCache");
    for (const dir of [cacheDir, swCache, swScript]) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, "entry"), "data", "utf8");
    }

    // 1. Service Worker cache directories are never scanned or removed
    const preview = await h.storage.preview({ categories: ["browser.cache"] });
    const cat = preview.categories[0]!;
    expect(cat.items.map((i) => i.id)).toEqual(["profile:prof_sw:Default/Cache"]);
    h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    await h.storage.waitForActiveRun();
    expect(fs.existsSync(cacheDir)).toBe(false);
    expect(fs.existsSync(swCache)).toBe(true);
    expect(fs.existsSync(swScript)).toBe(true);

    // 2. Missing browser service treats all profiles as busy (in_use)
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, "entry2"), "data2", "utf8");
    const noBrowserStorage = new StorageService({
      kernel: h.kernel,
      sessions: h.sessions,
      configStore: h.configStore,
      configService: h.router.configService,
      miraHome: h.miraHome,
    });
    disposables.push(() => noBrowserStorage.dispose());

    const noBrowserPreview = await noBrowserStorage.preview({
      categories: ["browser.cache"],
    });
    const nbCat = noBrowserPreview.categories[0]!;
    expect(nbCat.items).toEqual([]);
    expect(nbCat.kept).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "profile:prof_sw:Default/Cache",
          reason: "in_use",
        }),
      ]),
    );

    // 3. ProfileManager.isProfileBusy: an unreadable/corrupt/invalid lease lock conservatively returns true
    const pm = new ProfileManager({
      miraHome: h.miraHome,
      egressProxy: {} as never,
    });
    const profRoot = path.join(h.miraHome, "browser", "profiles");
    const mkProf = (id: string) => {
      const dir = path.join(profRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      return path.join(dir, "lock");
    };

    // Absent lock -> false
    mkProf("p_idle");
    expect(pm.isProfileBusy("p_idle")).toBe(false);

    // No lease lock, but a live Chrome still holds the user-data dir -> true
    const userData = path.join(path.dirname(mkProf("p_chrome")), "user-data");
    fs.mkdirSync(userData);
    fs.symlinkSync(`host-${process.pid}`, path.join(userData, "SingletonLock"));
    expect(pm.isProfileBusy("p_chrome")).toBe(true);

    // Corrupt JSON lock -> true
    fs.writeFileSync(mkProf("p_corrupt"), "{not-valid-json", "utf8");
    expect(pm.isProfileBusy("p_corrupt")).toBe(true);

    // Missing pid -> true
    fs.writeFileSync(mkProf("p_nopid"), "{}", "utf8");
    expect(pm.isProfileBusy("p_nopid")).toBe(true);

    // Unreadable lock (directory instead of file -> EISDIR, non-ENOENT) -> true
    fs.mkdirSync(mkProf("p_eisdir"), { recursive: true });
    expect(pm.isProfileBusy("p_eisdir")).toBe(true);

    // Current process PID -> true
    fs.writeFileSync(mkProf("p_live"), JSON.stringify({ pid: process.pid }), "utf8");
    expect(pm.isProfileBusy("p_live")).toBe(true);

    // Dead PID -> false
    fs.writeFileSync(mkProf("p_dead"), JSON.stringify({ pid: 999_999_999 }), "utf8");
    expect(pm.isProfileBusy("p_dead")).toBe(false);
  });

  it("Item 8: skipped StorageRunIssue keeps pure StorageKeepReason in reason and puts extra text in detail", async () => {
    const h = await setupHarness();
    const profCache = path.join(
      h.miraHome,
      "browser",
      "profiles",
      "prof_item8",
      "user-data",
      "Default",
      "Cache",
    );
    fs.mkdirSync(profCache, { recursive: true });
    fs.writeFileSync(path.join(profCache, "f"), "cached", "utf8");

    const preview = await h.storage.preview({ categories: ["browser.cache"] });
    expect(preview.itemCount).toBe(1);

    // Make profile busy between preview and clean (via a corrupt/live lease lock)
    fs.writeFileSync(
      path.join(h.miraHome, "browser", "profiles", "prof_item8", "lock"),
      JSON.stringify({ pid: process.pid }),
      "utf8",
    );

    h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    const done = await h.storage.waitForActiveRun();
    expect(done?.state).toBe("done");
    expect(done?.skipped).toBe(1);
    expect(done?.issues).toHaveLength(1);
    expect(done?.issues[0]).toEqual({
      categoryId: "browser.cache",
      label: "prof_item8 / Default/Cache",
      outcome: "skipped",
      reason: "in_use",
      detail: "Browser profile is running or leased",
    });
  });

  it("Item 10: selectPrunableVersions keeps the running process version directory as in_use (including symlink realpath)", () => {
    const miraHome = makeTempDir("mira-item10-");
    const vRoot = coreVersionsDir(miraHome);
    const makeVer = (id: string, installedAt: string) => {
      const dir = path.join(vRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      const bin = path.join(dir, CORE_BINARY_FILENAME);
      fs.writeFileSync(bin, "bin", "utf8");
      fs.writeFileSync(
        path.join(dir, "version.json"),
        JSON.stringify({ version: id, installedAt }),
        "utf8",
      );
      return { dir, bin };
    };

    const current = makeVer("v3.0.0", "2026-03-01T00:00:00.000Z");
    const prev = makeVer("v2.0.0", "2026-02-01T00:00:00.000Z");
    const runningOld = makeVer("v1.0.0", "2026-01-01T00:00:00.000Z");
    makeVer("v0.9.0", "2025-12-01T00:00:00.000Z");

    fs.symlinkSync(current.dir, coreCurrentLinkPath(miraHome));
    fs.symlinkSync(prev.dir, corePreviousLinkPath(miraHome));

    // Direct execPath inside v1.0.0
    const selDirect = selectPrunableVersions(miraHome, {
      keepRecent: 0,
      execPath: runningOld.bin,
    });
    expect(selDirect.removable.map((v) => v.id)).toEqual(["v0.9.0"]);
    expect(selDirect.kept.find((v) => v.id === "v1.0.0")?.reason).toBe("in_use");

    // Symlinked execPath resolving into v1.0.0
    const symExec = path.join(miraHome, "active-exec-link");
    fs.symlinkSync(runningOld.bin, symExec);
    const selSym = selectPrunableVersions(miraHome, {
      keepRecent: 0,
      execPath: symExec,
    });
    expect(selSym.removable.map((v) => v.id)).toEqual(["v0.9.0"]);
    expect(selSym.kept.find((v) => v.id === "v1.0.0")?.reason).toBe("in_use");
  });

  it("Item 13: executeRun throttles mid-run history persistence so interrupted runs preserve progress", async () => {
    const h = await setupHarness();
    let fakeNow = 1_700_000_000_000;
    const savedSnapshots: StorageRun[][] = [];
    const origSet = h.store.kv.set.bind(h.store.kv);
    vi.spyOn(h.store.kv, "set").mockImplementation(async (key, value) => {
      if (key === STORAGE_HISTORY_KV_KEY && Array.isArray(value)) {
        savedSnapshots.push(structuredClone(value) as StorageRun[]);
      }
      return origSet(key, value);
    });

    const testRoot = path.join(h.miraHome, "tmp");
    fs.mkdirSync(testRoot, { recursive: true });

    let removeStep = 0;
    const customArea: StorageArea = {
      id: "throttled-area",
      label: { en: "Throttled", zh: "节流测试" },
      roots: [testRoot],
      async usage() {
        return { bytes: 300 };
      },
      categories: [
        {
          id: "throttled.items",
          label: { en: "Throttled items", zh: "节流项" },
          description: { en: "desc", zh: "描述" },
          content: false,
          ageApplies: false,
          async scan() {
            return {
              items: [
                { id: "a", label: "A", bytes: 100 },
                { id: "b", label: "B", bytes: 100 },
                { id: "c", label: "C", bytes: 100 },
              ],
              kept: [],
            };
          },
          async remove() {
            removeStep++;
            // Item 1: +500ms (below throttle); Item 2: +2500ms (crosses throttle); Item 3: +500ms
            if (removeStep === 1) fakeNow += 500;
            else if (removeStep === 2) fakeNow += 2_500;
            else fakeNow += 500;
            return { status: "removed", freedBytes: 100 };
          },
        },
      ],
    };
    h.kernel.contributions.add(
      STORAGE_AREA_EXTENSION_POINT,
      customArea,
      "test-throttle",
    );

    const svc = new StorageService({
      kernel: h.kernel,
      sessions: h.sessions,
      configStore: h.configStore,
      configService: h.router.configService,
      miraHome: h.miraHome,
      now: () => fakeNow,
    });
    disposables.push(() => svc.dispose());

    const preview = await svc.preview({ categories: ["throttled.items"] });
    const run = svc.startClean({ planId: preview.planId, caller: CLI_CALLER });
    const done = await svc.waitForActiveRun();
    expect(done?.state).toBe("done");
    expect(done?.removed).toBe(3);

    // Must have persisted: initial running (processed=0), mid-run throttled snapshot (processed=2), and final done (processed=3)
    const runHistoryWrites = savedSnapshots
      .map((runs) => runs.find((r) => r.id === run.id))
      .filter((r): r is StorageRun => r !== undefined);
    expect(runHistoryWrites.some((r) => r.state === "running" && r.processed === 1)).toBe(false);
    expect(
      runHistoryWrites.some(
        (r) => r.state === "running" && r.processed === 2 && r.removed === 2,
      ),
    ).toBe(true);
    expect(runHistoryWrites.at(-1)?.state).toBe("done");
  });

  it("Fix 1 + Fix 2: StorageFs.remove runs synchronous recheck, isPathCurrentlyInUse, and parent-symlink check after size measurement right before rm", async () => {
    const miraHome = makeTempDir("mira-sfs-recheck-");
    const outsideDir = makeTempDir("mira-sfs-recheck-out-");
    const outsidePrecious = path.join(outsideDir, "target");
    fs.mkdirSync(outsidePrecious, { recursive: true });
    fs.writeFileSync(path.join(outsidePrecious, "keep.txt"), "precious", "utf8");

    const tmpRoot = path.join(miraHome, "tmp");
    const subDir = path.join(tmpRoot, "sub");
    const dirA = path.join(subDir, "dir-a");
    const dirB = path.join(subDir, "dir-b");
    const dirC = path.join(subDir, "dir-c");
    const dirSwapParent = path.join(tmpRoot, "swap-parent");
    const dirSwapTarget = path.join(dirSwapParent, "target");
    for (const d of [dirA, dirB, dirC, dirSwapTarget]) {
      fs.mkdirSync(d, { recursive: true });
      fs.writeFileSync(path.join(d, "f.txt"), "payload", "utf8");
    }

    let inUse = false;
    const storageFs = createStorageFs({
      miraHome,
      allowedRoots: [tmpRoot],
      isPathCurrentlyInUse: () => inUse,
    });

    const origReaddir = fs.promises.readdir;
    const spyReaddirOnce = (
      matchSuffix: string,
      onMeasure: () => void,
    ) => {
      let fired = false;
      return vi.spyOn(fs.promises, "readdir").mockImplementation((async (
        p: fs.PathLike,
        opts?: unknown,
      ) => {
        const res = await origReaddir(p, opts as never);
        if (!fired && String(p).endsWith(matchSuffix)) {
          fired = true;
          onMeasure();
        }
        return res;
      }) as typeof fs.promises.readdir);
    };

    // 1. recheck returns skipped after state changes during size measurement
    let becameBusy = false;
    let spy = spyReaddirOnce("dir-a", () => {
      becameBusy = true;
    });
    try {
      const res = await storageFs.remove(dirA, {
        recheck: () =>
          becameBusy
            ? { status: "skipped", reason: "in_use", detail: "busy mid-measure" }
            : undefined,
      });
      expect(res).toEqual({
        status: "skipped",
        reason: "in_use",
        detail: "busy mid-measure",
      });
      expect(fs.existsSync(path.join(dirA, "f.txt"))).toBe(true);
    } finally {
      spy.mockRestore();
    }

    // 2. recheck throws -> target is kept on disk and remove rejects
    spy = spyReaddirOnce("dir-b", () => {});
    try {
      await expect(
        storageFs.remove(dirB, {
          recheck: () => {
            throw new Error("recheck exploded");
          },
        }),
      ).rejects.toThrow("recheck exploded");
      expect(fs.existsSync(path.join(dirB, "f.txt"))).toBe(true);
    } finally {
      spy.mockRestore();
    }

    // 3. isPathCurrentlyInUse flips to true during size measurement -> kept as in_use
    inUse = false;
    spy = spyReaddirOnce("dir-c", () => {
      inUse = true;
    });
    try {
      const res = await storageFs.remove(dirC);
      expect(res).toMatchObject({ status: "skipped", reason: "in_use" });
      expect(fs.existsSync(path.join(dirC, "f.txt"))).toBe(true);
    } finally {
      inUse = false;
      spy.mockRestore();
    }

    // 4. Fix 2: parent directory below real MIRA_HOME swapped to symlink during size measurement
    const realSwapParent = fs.realpathSync(dirSwapParent);
    const parkedParent = path.join(tmpRoot, "swap-parent-moved");
    spy = spyReaddirOnce(path.join("swap-parent", "target"), () => {
      fs.renameSync(realSwapParent, parkedParent);
      fs.symlinkSync(outsideDir, realSwapParent);
    });
    try {
      const res = await storageFs.remove(dirSwapTarget);
      expect(res).toMatchObject({ status: "skipped", reason: "symlink" });
      expect(fs.existsSync(path.join(outsidePrecious, "keep.txt"))).toBe(true);
      expect(fs.existsSync(path.join(parkedParent, "target", "f.txt"))).toBe(true);
    } finally {
      spy.mockRestore();
    }
  });

  it("Fix 1: every core category catches mid-measurement races via StorageFs.remove recheck", async () => {
    const h = await setupHarness();
    const oldMs = 45 * 24 * 60 * 60 * 1000;

    // 1. browser.cache: profile becomes busy during size measurement
    const profDir = path.join(h.miraHome, "browser", "profiles", "prof-race");
    const cacheDir = path.join(profDir, "user-data", "Default", "Cache");
    fs.mkdirSync(cacheDir, { recursive: true });
    const cacheFile = path.join(cacheDir, "entry.dat");
    fs.writeFileSync(cacheFile, "cached-bytes", "utf8");

    // 2. browser.engines: old engine becomes active during size measurement
    const oldEngineDir = path.join(h.miraHome, "browser", "chrome", "101.0.0.0");
    fs.mkdirSync(oldEngineDir, { recursive: true });
    const oldEngineBin = path.join(oldEngineDir, "chrome");
    fs.writeFileSync(oldEngineBin, "engine-bin", "utf8");

    // 3. tmp.files: file inside old tmp tree is written during size measurement
    const oldTmpDir = path.join(h.miraHome, "tmp", "race-tree");
    fs.mkdirSync(oldTmpDir, { recursive: true });
    const oldTmpInner = path.join(oldTmpDir, "a.txt");
    fs.writeFileSync(oldTmpInner, "old", "utf8");
    setFileAge(oldTmpInner, oldMs);
    setFileAge(oldTmpDir, oldMs);

    // 4. tmp/bash-outputs: session becomes referenced during size measurement
    const bashSessId = "sess_bash_race_1";
    const bashDir = path.join(h.miraHome, "tmp", "bash-outputs", bashSessId);
    fs.mkdirSync(bashDir, { recursive: true });
    const bashOutFile = path.join(bashDir, "out.txt");
    fs.writeFileSync(bashOutFile, "output", "utf8");
    setFileAge(bashOutFile, oldMs);
    setFileAge(bashDir, oldMs);

    // 5. logs.files: old log file is written during size measurement
    const logsDir = path.join(h.miraHome, "logs");
    fs.mkdirSync(logsDir, { recursive: true });
    const raceLog = path.join(logsDir, "rotated-race.log");
    fs.writeFileSync(raceLog, "old-log", "utf8");
    setFileAge(raceLog, oldMs);

    // 6. runtimes.leftovers: nested file inside .install-old is written during size measurement
    const leftoverDir = path.join(h.miraHome, "runtimes", "demo", ".install-race");
    const leftoverSub = path.join(leftoverDir, "nested");
    fs.mkdirSync(leftoverSub, { recursive: true });
    const leftoverFile = path.join(leftoverSub, "part.bin");
    fs.writeFileSync(leftoverFile, "part", "utf8");
    setFileAge(leftoverFile, oldMs);
    setFileAge(leftoverSub, oldMs);
    setFileAge(leftoverDir, oldMs);

    // 7. core.versions: old version becomes core/current during size measurement
    const vRoot = coreVersionsDir(h.miraHome);
    const vCurrent = path.join(vRoot, "v2.0.0");
    const vRaceOld = path.join(vRoot, "v1.0.0-race");
    for (const [dir, ver] of [
      [vCurrent, "v2.0.0"],
      [vRaceOld, "v1.0.0-race"],
    ] as const) {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CORE_BINARY_FILENAME), "bin", "utf8");
      fs.writeFileSync(
        path.join(dir, "version.json"),
        JSON.stringify({ version: ver, installedAt: "2025-01-01T00:00:00.000Z" }),
        "utf8",
      );
    }
    fs.symlinkSync(vCurrent, coreCurrentLinkPath(h.miraHome));

    const preview = await h.storage.preview({
      categories: [
        "browser.cache",
        "browser.engines",
        "tmp.files",
        "logs.files",
        "runtimes.leftovers",
        "core.versions",
      ],
      olderThanDays: 30,
    });
    expect(preview.itemCount).toBe(7);

    // Trigger mutations strictly DURING StorageFs.remove's measurePathStats phase
    const browserSvc = h.router.browser;
    let engineActivated = false;
    const origGetEngineStatus = browserSvc.getEngineStatus.bind(browserSvc);
    const engineSpy = vi
      .spyOn(browserSvc, "getEngineStatus")
      .mockImplementation(() => {
        const base = origGetEngineStatus();
        return engineActivated ? { ...base, managedVersion: "101.0.0.0" } : base;
      });

    let bashSessionLive = false;
    const origHasSession = h.sessions.hasPersistedOrLiveSession.bind(h.sessions);
    const hasSessionSpy = vi
      .spyOn(h.sessions, "hasPersistedOrLiveSession")
      .mockImplementation((sid: string) =>
        sid === bashSessId && bashSessionLive ? true : origHasSession(sid),
      );

    // Note: core-areas calls measureTreeMaxMtimeMs (which uses readdir) BEFORE ctx.fs.remove,
    // and then StorageFs.remove calls measurePathStats (which calls readdir again).
    // Trigger on the LAST readdir / lstat inside StorageFs.remove for each target!
    const readdirCounts = new Map<string, number>();
    const origReaddir = fs.promises.readdir;
    const readdirSpy = vi
      .spyOn(fs.promises, "readdir")
      .mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
        const res = await origReaddir(p, opts as never);
        const s = String(p);
        let key = path.resolve(s);
        try {
          key = fs.realpathSync(key);
        } catch {
          // ignore
        }
        const count = (readdirCounts.get(key) ?? 0) + 1;
        readdirCounts.set(key, count);

        if (key.endsWith(path.join("Default", "Cache")) && count === 1) {
          fs.writeFileSync(
            path.join(profDir, "lock"),
            JSON.stringify({ pid: process.pid }),
            "utf8",
          );
        } else if (key.endsWith(path.join("chrome", "101.0.0.0")) && count === 1) {
          engineActivated = true;
        } else if (key.endsWith(path.join("tmp", "race-tree")) && count === 2) {
          fs.writeFileSync(path.join(oldTmpDir, "fresh.txt"), "new-write", "utf8");
        } else if (key.endsWith(path.join("bash-outputs", bashSessId)) && count === 2) {
          bashSessionLive = true;
        } else if (key.endsWith(".install-race") && count === 2) {
          // Overwrite nested file without changing top-level .install-race dir mtime
          fs.writeFileSync(leftoverFile, "active-install-update", "utf8");
        } else if (key.endsWith("v1.0.0-race") && count === 1) {
          fs.rmSync(coreCurrentLinkPath(h.miraHome), { force: true });
          fs.symlinkSync(vRaceOld, coreCurrentLinkPath(h.miraHome));
        }
        return res;
      }) as typeof fs.promises.readdir);

    let logLstatCount = 0;
    const origLstat = fs.promises.lstat;
    const lstatSpy = vi
      .spyOn(fs.promises, "lstat")
      .mockImplementation((async (p: fs.PathLike, opts?: unknown) => {
        const res = await origLstat(p, opts as never);
        if (String(p).endsWith("rotated-race.log")) {
          logLstatCount++;
          // Call 1: logs.files.remove lstat; Call 2: StorageFs.remove initial lstat;
          // Call 3: StorageFs.remove hasSymlinkBelowBase; Call 4: measurePathStats rootStat.
          if (logLstatCount === 4) {
            fs.appendFileSync(raceLog, "\nnewly written log line\n", "utf8");
          }
        }
        return res;
      }) as typeof fs.promises.lstat);

    try {
      h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
      const done = await h.storage.waitForActiveRun();
      expect(done?.state).toBe("done");
      expect(done?.removed).toBe(0);
      expect(done?.failed).toBe(0);
      expect(done?.skipped).toBe(7);

      const reasonByCatAndLabel = new Map(
        (done?.issues ?? []).map((i) => [`${i.categoryId}:${i.label}`, i.reason]),
      );
      expect(reasonByCatAndLabel.get("browser.cache:prof-race / Default/Cache")).toBe("in_use");
      expect(reasonByCatAndLabel.get("browser.engines:101.0.0.0")).toBe("in_use");
      expect(reasonByCatAndLabel.get("tmp.files:race-tree")).toBe("too_recent");
      expect(reasonByCatAndLabel.get(`tmp.files:bash-outputs/${bashSessId}`)).toBe("in_use");
      expect(reasonByCatAndLabel.get("logs.files:rotated-race.log")).toBe("in_use");
      expect(reasonByCatAndLabel.get("runtimes.leftovers:demo/.install-race")).toBe("changed");
      expect(reasonByCatAndLabel.get("core.versions:v1.0.0-race")).toBe("current_version");

      // Every single file must still exist on disk
      expect(fs.existsSync(cacheFile)).toBe(true);
      expect(fs.existsSync(oldEngineBin)).toBe(true);
      expect(fs.existsSync(oldTmpInner)).toBe(true);
      expect(fs.existsSync(bashOutFile)).toBe(true);
      expect(fs.existsSync(raceLog)).toBe(true);
      expect(fs.existsSync(leftoverFile)).toBe(true);
      expect(fs.existsSync(path.join(vRaceOld, CORE_BINARY_FILENAME))).toBe(true);
    } finally {
      readdirSpy.mockRestore();
      lstatSpy.mockRestore();
      engineSpy.mockRestore();
      hasSessionSpy.mockRestore();
    }
  });

  it("Fix 3: cancel causing throwIfAborted inside an area ends as cancelled with item neither failed nor removed", async () => {
    const h = await setupHarness();
    const areaRoot = path.join(h.miraHome, "tmp", "cancel-abort-area");
    fs.mkdirSync(areaRoot, { recursive: true });
    const targetFile = path.join(areaRoot, "item1.dat");
    fs.writeFileSync(targetFile, "keep-me", "utf8");

    let notifyEntered!: () => void;
    const entered = new Promise<void>((r) => {
      notifyEntered = r;
    });
    let releaseWait!: () => void;
    const waitGate = new Promise<void>((r) => {
      releaseWait = r;
    });

    const abortArea: StorageArea = {
      id: "abort-test",
      label: { en: "Abort test", zh: "取消测试" },
      roots: [areaRoot],
      async usage() {
        return { bytes: 7 };
      },
      categories: [
        {
          id: "abort.items",
          label: { en: "Abort items", zh: "取消项" },
          description: { en: "test", zh: "测试" },
          content: false,
          ageApplies: false,
          async scan() {
            return {
              items: [{ id: "item1.dat", label: "item1.dat", bytes: 7 }],
              kept: [],
            };
          },
          async remove(itemId, ctx) {
            notifyEntered();
            await waitGate;
            ctx.signal.throwIfAborted();
            return ctx.fs.remove(path.join(areaRoot, itemId));
          },
        },
      ],
    };
    h.kernel.contributions.add(STORAGE_AREA_EXTENSION_POINT, abortArea, "test-abort");

    const preview = await h.storage.preview({ categories: ["abort.items"] });
    const run = h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
    await entered;
    h.storage.cancelRun(run.id);
    releaseWait();

    const done = await h.storage.waitForActiveRun();
    expect(done?.state).toBe("cancelled");
    expect(done?.failed).toBe(0);
    expect(done?.removed).toBe(0);
    expect(done?.skipped).toBe(0);
    expect(done?.processed).toBe(0);
    expect(done?.issues).toEqual([]);
    expect(fs.existsSync(targetFile)).toBe(true);
  });

  it("Fix 4: Core shutdown during a run records interrupted unless the user cancelled first", async () => {
    // Subcase A: dispose() without prior cancelRun -> interrupted
    const hA = await setupHarness();
    let enterA!: () => void;
    const enteredA = new Promise<void>((r) => {
      enterA = r;
    });
    let releaseA!: () => void;
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });
    const slowAreaA: StorageArea = {
      id: "shutdown-a",
      label: { en: "Shutdown A", zh: "关闭 A" },
      roots: [],
      async usage() {
        return { bytes: 0 };
      },
      categories: [
        {
          id: "shutdown.a",
          label: { en: "Shutdown A", zh: "关闭 A" },
          description: { en: "test", zh: "测试" },
          content: false,
          ageApplies: false,
          async scan() {
            return {
              items: [{ id: "x", label: "x", bytes: 10 }],
              kept: [],
            };
          },
          async remove(_id, ctx) {
            enterA();
            await gateA;
            ctx.signal.throwIfAborted();
            return { status: "removed", freedBytes: 10 };
          },
        },
      ],
    };
    hA.kernel.contributions.add(STORAGE_AREA_EXTENSION_POINT, slowAreaA, "test-a");

    const svcA = new StorageService({
      kernel: hA.kernel,
      sessions: hA.sessions,
      configStore: hA.configStore,
      configService: hA.router.configService,
      miraHome: hA.miraHome,
    });
    const prevA = await svcA.preview({ categories: ["shutdown.a"] });
    const runA = svcA.startClean({ planId: prevA.planId, caller: CLI_CALLER });
    await enteredA;
    const waitA = svcA.waitForActiveRun();
    svcA.dispose();
    releaseA();
    const doneA = await waitA;
    expect(doneA?.state).toBe("interrupted");
    expect(doneA?.failed).toBe(0);
    const persistedA = (
      await hA.store.kv.get<StorageRun[]>(STORAGE_HISTORY_KV_KEY)
    )?.find((r) => r.id === runA.id);
    expect(persistedA?.state).toBe("interrupted");

    // Subcase B: cancelRun() called first, then dispose() -> cancelled
    const hB = await setupHarness();
    let enterB!: () => void;
    const enteredB = new Promise<void>((r) => {
      enterB = r;
    });
    let releaseB!: () => void;
    const gateB = new Promise<void>((r) => {
      releaseB = r;
    });
    const slowAreaB: StorageArea = {
      id: "shutdown-b",
      label: { en: "Shutdown B", zh: "关闭 B" },
      roots: [],
      async usage() {
        return { bytes: 0 };
      },
      categories: [
        {
          id: "shutdown.b",
          label: { en: "Shutdown B", zh: "关闭 B" },
          description: { en: "test", zh: "测试" },
          content: false,
          ageApplies: false,
          async scan() {
            return {
              items: [{ id: "y", label: "y", bytes: 10 }],
              kept: [],
            };
          },
          async remove(_id, ctx) {
            enterB();
            await gateB;
            ctx.signal.throwIfAborted();
            return { status: "removed", freedBytes: 10 };
          },
        },
      ],
    };
    hB.kernel.contributions.add(STORAGE_AREA_EXTENSION_POINT, slowAreaB, "test-b");

    const svcB = new StorageService({
      kernel: hB.kernel,
      sessions: hB.sessions,
      configStore: hB.configStore,
      configService: hB.router.configService,
      miraHome: hB.miraHome,
    });
    const prevB = await svcB.preview({ categories: ["shutdown.b"] });
    const runB = svcB.startClean({ planId: prevB.planId, caller: CLI_CALLER });
    await enteredB;
    const waitB = svcB.waitForActiveRun();
    svcB.cancelRun(runB.id);
    svcB.dispose();
    releaseB();
    const doneB = await waitB;
    expect(doneB?.state).toBe("cancelled");
  });

  it("Fix 5: many CLI/agent previews do not evict a plan previewed on a user surface", async () => {
    const h = await setupHarness();
    const tmpDir = path.join(h.miraHome, "tmp");
    fs.mkdirSync(tmpDir, { recursive: true });
    const oldTmp = path.join(tmpDir, "user-plan-file.tmp");
    fs.writeFileSync(oldTmp, "hello", "utf8");
    setFileAge(oldTmp, 45 * 24 * 60 * 60 * 1000);

    // Preview on interactive user surface via RPC
    const userPreview = (await h.router.dispatch(
      "storage.preview",
      { categories: ["tmp.files"], olderThanDays: 30 },
      DESKTOP_USER,
    )) as { planId: string };

    // Flood 25 previews from CLI and agent callers via RPC (exceeds per-group cap of 20)
    const nonUserPlanIds: string[] = [];
    for (let i = 0; i < 15; i++) {
      const p = (await h.router.dispatch(
        "storage.preview",
        { categories: ["tmp.files"], olderThanDays: 30 },
        CLI_CALLER,
      )) as { planId: string };
      nonUserPlanIds.push(p.planId);
    }
    for (let i = 0; i < 10; i++) {
      const p = (await h.router.dispatch(
        "storage.preview",
        {
          categories: ["tmp.files"],
          olderThanDays: 30,
          invokerSessionId: "sess_agent_flood",
        },
        DESKTOP_USER,
      )) as { planId: string };
      nonUserPlanIds.push(p.planId);
    }

    // Oldest non-user plan was evicted
    await expect(
      h.router.dispatch(
        "storage.clean",
        { planId: nonUserPlanIds[0]! },
        CLI_CALLER,
      ),
    ).rejects.toMatchObject({ code: "STORAGE_PLAN_EXPIRED" });

    // User-surface plan was NOT evicted and executes cleanly
    const run = (await h.router.dispatch(
      "storage.clean",
      { planId: userPreview.planId },
      DESKTOP_USER,
    )) as StorageRun;
    const done = await h.storage.waitForActiveRun();
    expect(done?.id).toBe(run.id);
    expect(done?.state).toBe("done");
    expect(done?.removed).toBe(1);
    expect(fs.existsSync(oldTmp)).toBe(false);
  });

  it("#54/#56: core.versions keeps in-flight upgrade target and updates/pending.json versions, and privacy span cache stays protected and counted once", async () => {
    const h = await setupHarness();
    const vRoot = coreVersionsDir(h.miraHome);
    const makeVer = (id: string, version: string, installedAt: string) => {
      const dir = path.join(vRoot, id);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, CORE_BINARY_FILENAME), "binary-data", "utf8");
      fs.writeFileSync(
        path.join(dir, "version.json"),
        JSON.stringify({ id, version, installedAt }),
        "utf8",
      );
      return dir;
    };

    const dirCurrent = makeVer("0.1.12-aaa", "0.1.12", "2026-05-01T00:00:00.000Z");
    const dirInFlight = makeVer("0.1.13-bbb", "0.1.13", "2026-05-02T00:00:00.000Z");
    const dirPendingTo = makeVer("0.1.14-ccc", "0.1.14", "2026-05-03T00:00:00.000Z");
    const dirRaceTarget = makeVer("0.1.11-ddd", "0.1.11", "2026-04-01T00:00:00.000Z");
    const dirOld = makeVer("0.1.9-old", "0.1.9", "2025-01-01T00:00:00.000Z");

    fs.symlinkSync(dirCurrent, coreCurrentLinkPath(h.miraHome));

    // updates/pending.json protects matching versions even before pending-upgrade.json exists
    const updatesDir = path.join(h.miraHome, "updates");
    fs.mkdirSync(updatesDir, { recursive: true });
    fs.writeFileSync(
      path.join(updatesDir, "pending.json"),
      JSON.stringify({
        appPath: "/Applications/Mira.app",
        fromVersion: "0.1.12",
        toVersion: "0.1.14",
      }),
      "utf8",
    );

    // Privacy-model span cache file added in #54
    const privacyCacheDir = path.join(h.miraHome, "privacy", "model", "astrlink-guard");
    fs.mkdirSync(privacyCacheDir, { recursive: true });
    const privacyCacheFile = path.join(privacyCacheDir, "results.json");
    const privacyPayload = JSON.stringify([["hash", []]]);
    fs.writeFileSync(privacyCacheFile, privacyPayload, "utf8");

    // Simulate DaemonService.upgrade holding dirInFlight during the drain wait
    let inFlightId: string | null = "0.1.13-bbb";
    const inFlightSpy = vi
      .spyOn(h.router.daemon, "getInFlightUpgradeVersionId")
      .mockImplementation(() => inFlightId);

    try {
      // S8: preview mutates nothing and keeps current, in-flight target, and updates/pending.json target
      const preview = await h.storage.preview({ categories: ["core.versions"] });
      const cat = preview.categories[0]!;
      expect(cat.items.map((i) => i.id).sort()).toEqual(["0.1.11-ddd", "0.1.9-old"]);
      const keptById = new Map(cat.kept.map((k) => [k.id, k.reason]));
      expect(keptById.get("0.1.12-aaa")).toBe("current_version");
      expect(keptById.get("0.1.13-bbb")).toBe("pending_upgrade");
      expect(keptById.get("0.1.14-ccc")).toBe("pending_upgrade");
      expect(fs.existsSync(dirOld)).toBe(true);
      expect(fs.existsSync(dirRaceTarget)).toBe(true);

      // Before clean executes, an upgrade/downgrade starts targeting dirRaceTarget
      inFlightId = "0.1.11-ddd";
      const run = h.storage.startClean({ planId: preview.planId, caller: CLI_CALLER });
      const done = await h.storage.waitForActiveRun();
      expect(done?.id).toBe(run.id);
      expect(done?.state).toBe("done");
      expect(done?.removed).toBe(1);
      expect(done?.skipped).toBe(1);
      expect(done?.issues.find((i) => i.label === "0.1.11")).toMatchObject({
        reason: "pending_upgrade",
      });
      expect(fs.existsSync(dirOld)).toBe(false);
      expect(fs.existsSync(dirRaceTarget)).toBe(true);
      expect(fs.existsSync(dirInFlight)).toBe(true);
      expect(fs.existsSync(dirPendingTo)).toBe(true);
      expect(fs.existsSync(dirCurrent)).toBe(true);

      // S4: privacy-model span cache is protected and counted once in `other` (not double-counted)
      const guardFs = createStorageFs({
        miraHome: h.miraHome,
        allowedRoots: [h.miraHome],
      });
      const removeCache = await guardFs.remove(privacyCacheFile);
      expect(removeCache).toMatchObject({ status: "skipped", reason: "protected" });
      expect(fs.existsSync(privacyCacheFile)).toBe(true);

      h.storage.getOverview({ refresh: true });
      const overview = await h.storage.waitForOverviewScan();
      const sumAreas = overview.areas.reduce((sum, a) => sum + (a.bytes ?? 0), 0);
      expect(overview.totalBytes).toBe(sumAreas);
      const otherArea = overview.areas.find((a) => a.id === "other");
      expect(otherArea?.bytes ?? 0).toBeGreaterThanOrEqual(Buffer.byteLength(privacyPayload));
    } finally {
      inFlightSpy.mockRestore();
    }
  });
});
