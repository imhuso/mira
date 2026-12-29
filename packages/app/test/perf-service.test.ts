import { describe, expect, it } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createKernel } from "@mira/kernel";
import type { AgentRuntime } from "@mira/runtime-api";
import type { PerfHudConfig, PerfSnapshot } from "@mira/ui-api";
import {
  CoreRpcRouter,
  LspWorkspaceService,
  MAX_WARM_TS_PROJECTS,
  MiraConfigStore,
  PERF_CONFIG_CHANGED_TOPIC,
  PerfService,
  parseDarwinVmStatOutput,
  parsePosixPsOutput,
  SessionService,
  TsLspWorkerEngine,
} from "../src/index.ts";

describe("PerfService & perf.* RPC commands", () => {
  it("parses POSIX ps output for desktop shell parent and recursive core children", () => {
    const samplePs = [
      "PID PPID RSS %CPU COMM",
      "100 1 131072 2.4 /Applications/Mira.app/Contents/MacOS/Mira",
      "200 100 262144 4.5 bun",
      "201 200 65536 1.2 node",
      "202 201 32768 0.8 typescript-language-server",
      "999 1 16384 0.1 other-daemon",
    ].join("\n");

    const parsed = parsePosixPsOutput(samplePs, 200, 100);
    expect(parsed.shell).toEqual({
      pid: 100,
      rssBytes: 131072 * 1024,
      cpuPercent: 2.4,
    });
    expect(parsed.childrenCount).toBe(2);
    expect(parsed.childrenRssBytes).toBe((65536 + 32768) * 1024);
    expect(parsed.childrenCpuPercent).toBe(2);
    expect(parsed.topChildren).toEqual([
      {
        name: "node",
        count: 1,
        rssBytes: 65536 * 1024,
        cpuPercent: 1.2,
      },
      {
        name: "typescript-language-server",
        count: 1,
        rssBytes: 32768 * 1024,
        cpuPercent: 0.8,
      },
    ]);
  });

  it("counts only Mira Desktop Shell + Core in totalRssBytes/totalCpuPercent, excluding external tool subprocesses", async () => {
    const kernel = createKernel();
    const shellRss = 117 * 1024 * 1024;
    const childRss = Math.round(3.69 * 1024 * 1024 * 1024);
    const service = new PerfService(kernel, {
      processTreeSampler: async () => ({
        shell: { pid: 100, rssBytes: shellRss, cpuPercent: 3.6 },
        childrenCount: 41,
        childrenRssBytes: childRss,
        childrenCpuPercent: 110.6,
        topChildren: [
          { name: "java", count: 2, rssBytes: 722 * 1024 * 1024, cpuPercent: 45.5 },
        ],
      }),
    });

    try {
      const snap = await service.getSnapshot();
      expect(snap.processTree.totalRssBytes).toBe(snap.core.rssBytes + shellRss);
      expect(snap.processTree.totalRssBytes).toBeLessThan(childRss);
      expect(snap.processTree.totalCpuPercent).toBe(
        Math.round((snap.core.cpuPercent + 3.6) * 10) / 10,
      );
      expect(snap.processTree.childrenCount).toBe(41);
      expect(snap.processTree.childrenRssBytes).toBe(childRss);
      expect(snap.processTree.topChildren?.[0]?.name).toBe("java");
    } finally {
      service.dispose();
    }
  });

  it("omits shell summary when parent PID is not a Mira desktop shell", () => {
    const samplePs = [
      "PID PPID RSS %CPU COMM",
      "50 1 8192 0.2 zsh",
      "200 50 262144 1.0 bun",
    ].join("\n");

    const parsed = parsePosixPsOutput(samplePs, 200, 50);
    expect(parsed.shell).toBeNull();
    expect(parsed.childrenCount).toBe(0);
  });

  it("discovers attached packaged Mira Desktop shell in launchd daemon mode (ppid=1) while excluding dev Cargo binaries", () => {
    const samplePs = [
      "PID PPID RSS %CPU COMM",
      "1386 1 338272 0.7 /Users/me/.mira/core/current/mira-core",
      "1595 1 101216 1.8 /Applications/Mira.app/Contents/MacOS/mira-desktop",
      "9002 46215 102464 1.4 target/debug/mira-desktop",
    ].join("\n");

    const formalDaemon = parsePosixPsOutput(samplePs, 1386, 1, {
      allowAttachedShell: true,
    });
    expect(formalDaemon.shell).toEqual({
      pid: 1595,
      rssBytes: 101216 * 1024,
      cpuPercent: 1.8,
    });

    // Isolated dev/smoke Core must not claim the formal Mira.app window
    const isolatedDaemon = parsePosixPsOutput(samplePs, 1386, 1, {
      allowAttachedShell: false,
    });
    expect(isolatedDaemon.shell).toBeNull();
  });

  it("reports serverDurationMs so pure IPC RTT is not polluted by ps subprocess latency", async () => {
    const kernel = createKernel();
    let sampleCount = 0;
    const service = new PerfService(kernel, {
      miraHomeDir: path.join(os.tmpdir(), "mira-perf-nondefault"),
      processTreeSampler: async () => {
        sampleCount += 1;
        await new Promise((r) => setTimeout(r, 25));
        return {
          shell: null,
          childrenCount: 0,
          childrenRssBytes: 0,
          childrenCpuPercent: 0,
          topChildren: [],
        };
      },
    });
    try {
      const snap = await service.getSnapshot();
      expect(sampleCount).toBe(1);
      expect(typeof snap.serverDurationMs).toBe("number");
      expect(snap.serverDurationMs!).toBeGreaterThanOrEqual(15);
    } finally {
      service.dispose();
    }
  });

  it("defaults to disabled with zero YAML footprint and supports set/toggle/snapshot via RPC", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-perf-test-"));
    try {
      const configPath = path.join(tmpDir, "config.yml");
      fs.writeFileSync(path.join(tmpDir, "state.sqlite"), Buffer.alloc(4096));
      fs.writeFileSync(
        path.join(tmpDir, "state.sqlite-wal"),
        Buffer.alloc(1024),
      );

      const kernel = createKernel();
      const configStore = new MiraConfigStore(configPath);
      kernel.services.register("mira.config.store", configStore, "test");

      const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
        headless: true,
      });

      const events: PerfHudConfig[] = [];
      kernel.events.on(PERF_CONFIG_CHANGED_TOPIC, (payload) => {
        const p = payload as { readonly config: PerfHudConfig };
        events.push(p.config);
      });

      // 1. Default state is disabled at 1500ms
      const initial = (await router.dispatch("perf.get")) as PerfHudConfig;
      expect(initial).toEqual({ enabled: false, intervalMs: 1500 });
      expect(fs.existsSync(configPath)).toBe(false);

      // 2. Toggle on persists to config.yml and broadcasts perf.config.changed
      const enabledCfg = (await router.dispatch(
        "perf.toggle",
      )) as PerfHudConfig;
      expect(enabledCfg).toEqual({ enabled: true, intervalMs: 1500 });
      expect(events.at(-1)).toEqual({ enabled: true, intervalMs: 1500 });
      expect(fs.readFileSync(configPath, "utf8")).toContain("enabled: true");

      // 3. Update sampling interval and positional state
      const fastCfg = (await router.dispatch("perf.set", {
        intervalMs: 1000,
      })) as PerfHudConfig;
      expect(fastCfg).toEqual({ enabled: true, intervalMs: 1000 });

      // 4. Snapshot returns Core, process tree, system, SQLite, and workload metrics
      const snap = (await router.dispatch("perf.snapshot")) as PerfSnapshot;
      expect(snap.config).toEqual({ enabled: true, intervalMs: 1000 });
      expect(snap.core.pid).toBe(process.pid);
      expect(snap.core.rssBytes).toBeGreaterThan(0);
      expect(snap.core.heapUsedBytes).toBeGreaterThan(0);
      expect(snap.processTree.totalRssBytes).toBeGreaterThanOrEqual(
        snap.core.rssBytes,
      );
      expect(snap.system.cpuCores).toBeGreaterThanOrEqual(1);
      expect(snap.storage.stateDbBytes).toBe(4096);
      expect(snap.storage.stateWalBytes).toBe(1024);
      expect(snap.storage.totalDbBytes).toBe(5120);
      expect(snap.workload.totalSessions).toBe(0);

      // 5. Restoring defaults removes `perf:` from serialized config.yml
      const resetCfg = (await router.dispatch("perf.set", {
        state: "off",
        intervalMs: 1500,
      })) as PerfHudConfig;
      expect(resetCfg).toEqual({ enabled: false, intervalMs: 1500 });
      expect(fs.readFileSync(configPath, "utf8")).not.toContain("perf:");

      // 6. Rejects out-of-range intervalMs
      await expect(
        router.dispatch("perf.set", { intervalMs: 100 }),
      ).rejects.toThrow(/intervalMs/);

      await router.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("releases underlying RuntimeSession on archiveSession and sweeps idle child subagent sessions", async () => {
    const disposedIds: string[] = [];
    let seq = 0;
    const runtime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: false,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      }),
      describe: () => ({
        id: "stub",
        label: "Stub",
        description: "Stub",
        source: "bundled",
        state: "ready",
      }),
      supportedApis: () => [],
      listModels: async () => [],
      async createSession(opts) {
        const sessionId = `s-${++seq}`;
        return {
          ref: { runtimeId: "stub", sessionId, cwd: opts.cwd },
          async *prompt() {},
          async abort() {},
          async respond() {},
          async setModel() {},
          async dispose() {
            disposedIds.push(sessionId);
          },
        };
      },
      async resumeSession(ref) {
        return {
          ref,
          async *prompt() {},
          async abort() {},
          async respond() {},
          async setModel() {},
          async dispose() {
            disposedIds.push(ref.sessionId);
          },
        };
      },
    };

    const kernel = createKernel();
    kernel.services.register("runtime", runtime, "test");
    const sessions = new SessionService(kernel);
    try {
      const parent = await sessions.createSession({ cwd: os.tmpdir() });
      const child = await sessions.createSession({
        cwd: os.tmpdir(),
        metadata: { parentSessionId: parent.id, isSubagent: true },
      });

      // Child subagent sessions use shorter childIdleTtlMs while parent stays warm
      const sweptChildren = await sessions.sweepIdleRuntimeSessions(
        10 * 60_000,
        Date.now() + 3 * 60_000,
        2 * 60_000,
      );
      expect(sweptChildren).toBe(1);
      expect(disposedIds).toEqual([child.id]);

      // Archiving parent immediately disposes its live RuntimeSession
      await sessions.archiveSession(parent.id, { force: true });
      expect(disposedIds).toEqual([child.id, parent.id]);
    } finally {
      await sessions.disposeAll();
    }
  });

  it("keeps an idle session whose runtime holds pending background work and releases it once the hold ends", async () => {
    const disposedIds: string[] = [];
    let seq = 0;
    let holdUntil: number | undefined;
    const runtime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: false,
        rewind: "none",
        steer: false,
        listModels: false,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      }),
      describe: () => ({
        id: "stub",
        label: "Stub",
        description: "Stub",
        source: "bundled",
        state: "ready",
      }),
      supportedApis: () => [],
      listModels: async () => [],
      async createSession(opts) {
        const sessionId = `s-${++seq}`;
        return {
          ref: { runtimeId: "stub", sessionId, cwd: opts.cwd },
          async *prompt() {},
          async abort() {},
          async respond() {},
          async setModel() {},
          backgroundHoldUntil: () => holdUntil,
          async dispose() {
            disposedIds.push(sessionId);
          },
        };
      },
      async resumeSession() {
        throw new Error("not resumable");
      },
    };

    const kernel = createKernel();
    kernel.services.register("runtime", runtime, "test");
    const sessions = new SessionService(kernel);
    try {
      const session = await sessions.createSession({ cwd: os.tmpdir() });
      const idleTtlMs = 3 * 60_000;
      const pastTtl = Date.now() + 4 * 60_000;

      // A refresh pending past the idle TTL keeps the runtime alive.
      holdUntil = pastTtl + 60_000;
      expect(await sessions.sweepIdleRuntimeSessions(idleTtlMs, pastTtl)).toBe(0);
      expect(disposedIds).toEqual([]);

      // An expired hold no longer protects the session.
      expect(
        await sessions.sweepIdleRuntimeSessions(idleTtlMs, holdUntil),
      ).toBe(1);
      expect(disposedIds).toEqual([session.id]);

      // Warming stopped: the next idle session is released on the normal TTL.
      const second = await sessions.createSession({ cwd: os.tmpdir() });
      holdUntil = undefined;
      expect(await sessions.sweepIdleRuntimeSessions(idleTtlMs, pastTtl)).toBe(1);
      expect(disposedIds).toEqual([session.id, second.id]);
    } finally {
      await sessions.disposeAll();
    }
  });

  it("isolates TypeScript LanguageService out-of-process and caps warm tsconfig projects via LRU eviction", async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mira-ts-lru-"));
    const engine = new TsLspWorkerEngine(MAX_WARM_TS_PROJECTS);
    const lsp = new LspWorkspaceService();
    try {
      const dirs = ["pkg-a", "pkg-b", "pkg-c"].map((name) => {
        const dir = path.join(tmpRoot, name);
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(
          path.join(dir, "tsconfig.json"),
          JSON.stringify({
            compilerOptions: { strict: true, target: "ES2022", module: "ESNext" },
          }),
        );
        const file = path.join(dir, "index.ts");
        fs.writeFileSync(file, `export const ${name.replace("-", "_")} = 1;\n`);
        return { dir, file };
      });

      for (const item of dirs) {
        const res = await engine.collectDiagnostics({
          absPath: item.file,
          displayPath: "index.ts",
          cwd: item.dir,
        });
        expect(res.items).toEqual([]);
      }
      expect(engine.activeProjectCount).toBe(MAX_WARM_TS_PROJECTS);

      // Out-of-process LspWorkspaceService surfaces TS errors without loading compiler in Core
      const brokenFile = path.join(dirs[0]!.dir, "broken.ts");
      fs.writeFileSync(brokenFile, 'export const bad: number = "oops";\n');
      const diags = await lsp.collectPostWriteDiagnostics({
        cwd: dirs[0]!.dir,
        files: [
          {
            absPath: brokenFile,
            displayPath: "broken.ts",
            operation: "create",
          },
        ],
      });
      expect(diags.some((d) => d.code === "TS2322")).toBe(true);
    } finally {
      engine.dispose();
      lsp.dispose();
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it("disables idle warming on child subagents, ignores child backgroundHoldUntil on sweep, and emits background warming usage", async () => {
    const disposedIds: string[] = [];
    const capturedOpts: Array<{
      readonly isSubagent: boolean;
      readonly idleWarming?: boolean;
      readonly onBackgroundUsage?: (u: {
        readonly tokens: {
          readonly inputTokens: number;
          readonly outputTokens: number;
          readonly cacheReadTokens?: number;
        };
        readonly cost?: number;
      }) => void;
    }> = [];
    let seq = 0;
    const futureHold = Date.now() + 25 * 60_000;
    const runtime: AgentRuntime = {
      id: "stub",
      capabilities: () => ({
        subagents: false,
        sessionResume: true,
        thinkingStream: false,
        approvalCallback: false,
        mcp: false,
        modelSwitching: false,
        modelProviders: false,
        costTracking: true,
        rewind: "none",
        steer: false,
        listModels: false,
        modelSwitchInTurn: false,
        permissionModes: ["default"],
      }),
      supportedApis: () => [],
      listModels: async () => [],
      async createSession(opts) {
        const sessionId = `s-bg-${++seq}`;
        capturedOpts.push({
          isSubagent: opts.metadata?.isSubagent === true,
          idleWarming: opts.promptCache?.idleWarming,
          onBackgroundUsage: opts.onBackgroundUsage,
        });
        return {
          ref: { runtimeId: "stub", sessionId, cwd: opts.cwd },
          async *prompt() {},
          async abort() {},
          async respond() {},
          async setModel() {},
          backgroundHoldUntil: () => futureHold,
          async dispose() {
            disposedIds.push(sessionId);
          },
        };
      },
      async resumeSession(ref) {
        return {
          ref,
          async *prompt() {},
          async abort() {},
          async respond() {},
          async setModel() {},
          async dispose() {
            disposedIds.push(ref.sessionId);
          },
        };
      },
    };

    const kernel = createKernel();
    kernel.services.register("runtime", runtime, "test");
    const usageEvents: Array<{
      readonly sessionId: string;
      readonly event: {
        readonly type: string;
        readonly cost?: number;
        readonly background?: boolean;
      };
    }> = [];
    kernel.events.on("session.event", (p: unknown) => {
      const rec = p as {
        sessionId: string;
        event: { type: string; cost?: number; background?: boolean };
      };
      if (rec?.event?.type === "usage") {
        usageEvents.push(rec);
      }
    });

    const sessions = new SessionService(kernel);
    try {
      const root = await sessions.createSession({ cwd: os.tmpdir() });
      const child = await sessions.createSession({
        cwd: os.tmpdir(),
        metadata: { parentSessionId: root.id, isSubagent: true },
      });

      expect(capturedOpts[0]?.idleWarming).toBeUndefined();
      expect(capturedOpts[1]?.idleWarming).toBe(false);

      // Background cache-warmer usage on root session flows onto session.event bus
      capturedOpts[0]?.onBackgroundUsage?.({
        tokens: { inputTokens: 2, outputTokens: 1, cacheReadTokens: 48_000 },
        cost: 0.009628,
      });
      expect(usageEvents).toHaveLength(1);
      expect(usageEvents[0]?.sessionId).toBe(root.id);
      expect(usageEvents[0]?.event.cost).toBeCloseTo(0.009628);
      expect(usageEvents[0]?.event.background).toBe(true);

      // Sweep after 60s: root stays held by futureHold, while child subagent is
      // reclaimed despite reporting backgroundHoldUntil.
      const swept = await sessions.sweepIdleRuntimeSessions(
        3 * 60_000,
        Date.now() + 60_000,
        30_000,
      );
      expect(swept).toBe(1);
      expect(disposedIds).toEqual([child.id]);
    } finally {
      await sessions.disposeAll();
    }
  });

  it("parses macOS vm_stat with Activity Monitor semantics and clamps core heapTotal >= heapUsed", async () => {
    const sampleVmStat = [
      "Mach Virtual Memory Statistics: (page size of 16384 bytes)",
      "Pages free:                                    11033.",
      "Pages active:                                1127522.",
      "Pages inactive:                              1129247.",
      "Pages speculative:                              2979.",
      "Pages wired down:                             424069.",
      "Pages purgeable:                               42007.",
      "File-backed pages:                            757818.",
      "Anonymous pages:                             1501930.",
      "Pages occupied by compressor:                1452815.",
    ].join("\n");
    const total64Gb = 64 * 1024 * 1024 * 1024;
    const parsed = parseDarwinVmStatOutput(sampleVmStat, total64Gb);
    expect(parsed).not.toBeNull();
    // (1501930 - 42007 + 424069 + 1452815) * 16384 / 64GB ≈ 79.6% (not 99.8%)
    expect(parsed!.usedMemPercent).toBeGreaterThan(75);
    expect(parsed!.usedMemPercent).toBeLessThan(85);
    expect(parsed!.freeMemBytes).toBeGreaterThan(10 * 1024 * 1024 * 1024);

    // Custom systemMemorySampler override is reflected in PerfService snapshot
    const kernel = createKernel();
    const service = new PerfService(kernel, {
      processTreeSampler: async () => ({
        shell: null,
        childrenCount: 0,
        childrenRssBytes: 0,
        childrenCpuPercent: 0,
        topChildren: [],
      }),
      systemMemorySampler: async (total) => ({
        freeMemBytes: Math.round(total * 0.45),
        usedMemPercent: 55.0,
      }),
    });
    try {
      const snap = await service.getSnapshot();
      expect(snap.system.usedMemPercent).toBe(55.0);
      expect(snap.core.heapTotalBytes).toBeGreaterThanOrEqual(
        snap.core.heapUsedBytes,
      );
    } finally {
      service.dispose();
    }
  });
});
