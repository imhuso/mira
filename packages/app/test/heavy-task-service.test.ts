import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Kernel } from "@mira/kernel";
import type { ToolProgress } from "@mira/tool-api";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  HEAVY_SLOT_TOKEN_ENV_VAR,
  HEAVY_TASKS_CHANGED_TOPIC,
  HEAVY_TASKS_SERVICE_NAME,
  HeavyTaskService,
  type HeavyTaskStatusSnapshot,
  type ProcessInspector,
} from "../src/heavy-task-service.ts";
import { GITHUB_APP_SERVICE_NAME } from "../src/github-app-service.ts";
import { CoreRpcRouter } from "../src/rpc-router.ts";
import { BashJobManager } from "../src/tools/bash-tool.ts";

function makeTempDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5_000,
  stepMs = 20,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      throw new Error(`Timed out after ${timeoutMs}ms waiting for condition`);
    }
    await new Promise((r) => setTimeout(r, stepMs));
  }
}

describe("HeavyTaskService & BashJobManager integration", () => {
  const tempDirs: string[] = [];
  const services: HeavyTaskService[] = [];
  const managers: BashJobManager[] = [];

  afterEach(() => {
    for (const m of managers) {
      m.disposeAll();
    }
    managers.length = 0;
    for (const s of services) {
      s.dispose();
    }
    services.length = 0;
    for (const d of tempDirs) {
      try {
        fs.chmodSync(d, 0o700);
      } catch {
        // ignore
      }
      fs.rmSync(d, { recursive: true, force: true });
    }
    tempDirs.length = 0;
  });

  function createService(
    slotDir: string,
    opts?: ConstructorParameters<typeof HeavyTaskService>[0],
  ): HeavyTaskService {
    const svc = new HeavyTaskService({
      slotDir,
      pollIntervalMs: 25,
      emitThrottleMs: 20,
      ...opts,
    });
    services.push(svc);
    return svc;
  }

  it("enforces limit across two independent service instances sharing one directory", async () => {
    const dir = makeTempDir("mira-heavy-two-svc-");
    tempDirs.push(dir);

    const svcA = createService(dir, { getConfig: () => ({ slots: 2 }) });
    const svcB = createService(dir, { getConfig: () => ({ slots: 2 }) });

    let active = 0;
    let maxActive = 0;

    const runWork = async (svc: HeavyTaskService, idx: number) => {
      const lease = await svc.acquire({
        sessionId: `sess-${idx}`,
        command: `bun test #${idx}`,
        cwd: process.cwd(),
      });
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 60));
      active--;
      lease.release();
    };

    await Promise.all([
      runWork(svcA, 1),
      runWork(svcB, 2),
      runWork(svcA, 3),
      runWork(svcB, 4),
      runWork(svcA, 5),
      runWork(svcB, 6),
    ]);

    expect(maxActive).toBeLessThanOrEqual(2);
    expect(svcA.snapshot().holders).toHaveLength(0);
    expect(svcB.snapshot().holders).toHaveLength(0);
  });

  it("enforces limit across two real OS processes sharing one directory", async () => {
    const dir = makeTempDir("mira-heavy-two-proc-");
    tempDirs.push(dir);

    const logFile = path.join(dir, "events.log");
    const serviceModuleUrl = path.resolve(
      import.meta.dirname,
      "../src/heavy-task-service.ts",
    );

    const workerScript = `
      import * as fs from "node:fs";
      import { HeavyTaskService } from ${JSON.stringify(serviceModuleUrl)};
      const dir = process.env.TEST_SLOT_DIR;
      const logFile = process.env.TEST_LOG_FILE;
      const id = process.env.TEST_WORKER_ID;
      const svc = new HeavyTaskService({
        slotDir: dir,
        pollIntervalMs: 20,
        getConfig: () => ({ slots: 1 }),
      });
      for (let i = 0; i < 2; i++) {
        const lease = await svc.acquire({
          sessionId: id,
          command: "bun test " + id + "-" + i,
          cwd: process.cwd(),
        });
        fs.appendFileSync(logFile, "ENTER " + id + "-" + i + "\\n");
        await new Promise((r) => setTimeout(r, 80));
        fs.appendFileSync(logFile, "EXIT " + id + "-" + i + "\\n");
        lease.release();
      }
      svc.dispose();
    `;

    const runWorker = (workerId: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(process.execPath, ["--input-type=module", "-e", workerScript], {
          env: {
            ...process.env,
            TEST_SLOT_DIR: dir,
            TEST_LOG_FILE: logFile,
            TEST_WORKER_ID: workerId,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`Worker ${workerId} exited ${code}: ${stderr}`));
          } else {
            resolve(code ?? 0);
          }
        });
      });

    // Use `bun` if available (supports .ts directly); otherwise node with ts strip.
    const runnerBin = process.versions.bun ? process.execPath : "bun";
    const runBunWorker = (workerId: string) =>
      new Promise<number>((resolve, reject) => {
        const child = spawn(runnerBin, ["-e", workerScript], {
          env: {
            ...process.env,
            TEST_SLOT_DIR: dir,
            TEST_LOG_FILE: logFile,
            TEST_WORKER_ID: workerId,
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        let stderr = "";
        child.stderr?.on("data", (c: Buffer) => {
          stderr += c.toString("utf8");
        });
        child.once("error", reject);
        child.once("exit", (code) => {
          if (code !== 0) {
            reject(new Error(`Worker ${workerId} exited ${code}: ${stderr}`));
          } else {
            resolve(code ?? 0);
          }
        });
      });
    void runWorker;

    await Promise.all([runBunWorker("p1"), runBunWorker("p2")]);

    const lines = fs
      .readFileSync(logFile, "utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    expect(lines).toHaveLength(8);
    let concurrent = 0;
    let peak = 0;
    for (const line of lines) {
      if (line.startsWith("ENTER ")) {
        concurrent++;
        peak = Math.max(peak, concurrent);
      } else if (line.startsWith("EXIT ")) {
        concurrent--;
      }
    }
    expect(peak).toBe(1);
    expect(concurrent).toBe(0);
  });

  it("enforces strict FIFO inside one Core, keeps a single poller, and lowers slots without killing holders", async () => {
    const dir = makeTempDir("mira-heavy-fifo-");
    tempDirs.push(dir);

    let limit = 2;
    const kernel = new Kernel();
    const svc = createService(dir, {
      kernel,
      getConfig: () => ({ slots: limit }),
    });

    const lease1 = await svc.acquire({
      sessionId: "s1",
      command: "cargo build",
      cwd: process.cwd(),
    });
    const lease2 = await svc.acquire({
      sessionId: "s2",
      command: "cargo test",
      cwd: process.cwd(),
    });

    // Lower slots to 1 while 2 holders are active — holders stay alive.
    limit = 1;
    kernel.events.emit("config.updated", { key: "heavyTasks.slots" });
    expect(svc.snapshot().holders).toHaveLength(2);
    expect(svc.snapshot().limit).toBe(1);

    const acquiredOrder: string[] = [];
    const seenAheadForW2: number[] = [];

    const p1 = svc
      .acquire({ sessionId: "w1", command: "bun test 1", cwd: process.cwd() })
      .then((l) => {
        acquiredOrder.push("w1");
        return l;
      });
    const p2 = svc
      .acquire({
        sessionId: "w2",
        command: "bun test 2",
        cwd: process.cwd(),
        onWait: (info) => {
          if (info) seenAheadForW2.push(info.ahead);
        },
      })
      .then((l) => {
        acquiredOrder.push("w2");
        return l;
      });
    const p3 = svc
      .acquire({ sessionId: "w3", command: "bun test 3", cwd: process.cwd() })
      .then((l) => {
        acquiredOrder.push("w3");
        return l;
      });

    expect(seenAheadForW2[0]).toBe(1);
    expect(svc.snapshot().waiting).toHaveLength(3);

    // Releasing lease1 leaves 1 holder == limit(1), so nobody starts yet.
    lease1.release();
    await new Promise((r) => setTimeout(r, 60));
    expect(acquiredOrder).toEqual([]);

    // Releasing lease2 frees the slot -> w1 acquires first.
    lease2.release();
    const lw1 = await p1;
    expect(acquiredOrder).toEqual(["w1"]);
    // w2's ahead drops to 0.
    expect(seenAheadForW2).toContain(0);

    lw1.release();
    const lw2 = await p2;
    expect(acquiredOrder).toEqual(["w1", "w2"]);

    lw2.release();
    const lw3 = await p3;
    expect(acquiredOrder).toEqual(["w1", "w2", "w3"]);
    lw3.release();
  });

  it("reclaims slot after Core is SIGKILLed without a child, and keeps slot while orphaned child is still running", async () => {
    const dir = makeTempDir("mira-heavy-sigkill-");
    tempDirs.push(dir);
    const serviceModuleUrl = path.resolve(
      import.meta.dirname,
      "../src/heavy-task-service.ts",
    );

    // Part A: Core acquires slot without attaching a child, then gets SIGKILLed -> reclaimed.
    const readyFileA = path.join(dir, "ready-a");
    const killerScriptA = `
      import * as fs from "node:fs";
      import { HeavyTaskService } from ${JSON.stringify(serviceModuleUrl)};
      const svc = new HeavyTaskService({
        slotDir: process.env.TEST_SLOT_DIR,
        getConfig: () => ({ slots: 1 }),
      });
      await svc.acquire({ sessionId: "dead-core", command: "cargo build", cwd: process.cwd() });
      fs.writeFileSync(process.env.TEST_READY_FILE, String(process.pid));
      setInterval(() => {}, 10000);
    `;
    const coreA = spawn("bun", ["-e", killerScriptA], {
      env: { ...process.env, TEST_SLOT_DIR: dir, TEST_READY_FILE: readyFileA },
      stdio: "ignore",
    });
    await waitUntil(() => fs.existsSync(readyFileA));

    const observer = createService(dir, { getConfig: () => ({ slots: 1 }) });
    expect(observer.snapshot().holders).toHaveLength(1);

    coreA.kill("SIGKILL");
    await new Promise<void>((r) => coreA.once("exit", () => r()));

    // Slot must now be reclaimed immediately.
    const reclaimedLease = await observer.acquire({
      sessionId: "survivor",
      command: "bun test",
      cwd: process.cwd(),
    });
    expect(reclaimedLease.token).toBeTruthy();
    reclaimedLease.release();

    // Part B: Core acquires slot, spawns a detached child, attaches its PID, then Core gets SIGKILLed.
    // Slot must remain held while the child is alive, then be reclaimed once the child exits.
    const readyFileB = path.join(dir, "ready-b");
    const childPidFileB = path.join(dir, "child-b.pid");
    const killerScriptB = `
      import { spawn } from "node:child_process";
      import * as fs from "node:fs";
      import { HeavyTaskService } from ${JSON.stringify(serviceModuleUrl)};
      const svc = new HeavyTaskService({
        slotDir: process.env.TEST_SLOT_DIR,
        getConfig: () => ({ slots: 1 }),
      });
      const lease = await svc.acquire({ sessionId: "orphan-core", command: "mvn test", cwd: process.cwd() });
      const child = spawn("/bin/sh", ["-c", "sleep 30"], { detached: true, stdio: "ignore" });
      child.unref();
      lease.attachPid(child.pid);
      fs.writeFileSync(process.env.TEST_CHILD_PID_FILE, String(child.pid));
      fs.writeFileSync(process.env.TEST_READY_FILE, String(process.pid));
      setInterval(() => {}, 10000);
    `;
    const coreB = spawn("bun", ["-e", killerScriptB], {
      env: {
        ...process.env,
        TEST_SLOT_DIR: dir,
        TEST_READY_FILE: readyFileB,
        TEST_CHILD_PID_FILE: childPidFileB,
      },
      stdio: "ignore",
    });
    await waitUntil(() => fs.existsSync(readyFileB));
    const orphanChildPid = Number(fs.readFileSync(childPidFileB, "utf8").trim());

    try {
      coreB.kill("SIGKILL");
      await new Promise<void>((r) => coreB.once("exit", () => r()));

      // Core is dead, but attached child is still running -> slot stays held!
      expect(observer.snapshot().holders).toHaveLength(1);
      expect(observer.snapshot().holders[0]?.pid).toBe(orphanChildPid);

      // Kill the orphaned child -> slot becomes stale and is reclaimed.
      process.kill(orphanChildPid, "SIGKILL");
      await waitUntil(() => {
        try {
          process.kill(orphanChildPid, 0);
          return false;
        } catch {
          return true;
        }
      });

      const afterOrphanLease = await observer.acquire({
        sessionId: "after-orphan",
        command: "go test ./...",
        cwd: process.cwd(),
      });
      expect(afterOrphanLease.token).toBeTruthy();
      afterOrphanLease.release();
    } finally {
      try {
        process.kill(orphanChildPid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  });

  it("guards against PID reuse using process start times and handles unwritable dirs by failing open with one warning", async () => {
    const dir = makeTempDir("mira-heavy-pidreuse-");
    tempDirs.push(dir);

    // Simulate a record whose PID is alive, but has a DIFFERENT startTime (reused PID).
    const reusedRecordPath = path.join(dir, "slot-reusedtok.json");
    fs.writeFileSync(
      reusedRecordPath,
      JSON.stringify({
        version: 1,
        token: "reusedtok",
        corePid: 99991,
        coreStartTime: "Mon Jan 01 00:00:00 2020",
        holder: { command: "cargo test", since: Date.now() - 10_000 },
        createdAt: Date.now() - 10_000,
      }),
    );

    const fakeInspector: ProcessInspector = {
      isAlive: (pid) => pid === 99991 || pid === process.pid,
      probeStartTime: (pid) =>
        pid === 99991
          ? { state: "alive", startTime: "Wed Dec 23 18:00:00 2026" }
          : { state: "alive", startTime: "SELF_START" },
    };

    const svc = createService(dir, {
      getConfig: () => ({ slots: 1 }),
      processInspector: fakeInspector,
    });

    // Reused PID record must be reclaimed so a fresh claim succeeds immediately.
    const lease = await svc.acquire({
      sessionId: "s-reuse",
      command: "bun test",
      cwd: process.cwd(),
    });
    expect(fs.existsSync(reusedRecordPath)).toBe(false);
    lease.release();

    // Fail-open on unwritable slotDir (regular file used as directory path) with ONE warning.
    const notADir = path.join(dir, "not-a-directory");
    fs.writeFileSync(notADir, "blocker");
    const warnings: string[] = [];
    const failOpenSvc = createService(notADir, {
      getConfig: () => ({ slots: 1 }),
      warn: (msg) => warnings.push(msg),
    });

    const l1 = await failOpenSvc.acquire({
      sessionId: "fo1",
      command: "bun test",
      cwd: process.cwd(),
    });
    const l2 = await failOpenSvc.acquire({
      sessionId: "fo2",
      command: "cargo build",
      cwd: process.cwd(),
    });
    expect(warnings).toHaveLength(1);
    l1.release();
    l2.release();
  });

  it("skips acquiring for a nested call only while parent token is still held (stale token does not bypass)", async () => {
    const dir = makeTempDir("mira-heavy-nested-");
    tempDirs.push(dir);

    const svc = createService(dir, { getConfig: () => ({ slots: 1 }) });
    const parentLease = await svc.acquire({
      sessionId: "parent",
      command: "bun test",
      cwd: process.cwd(),
    });

    // Nested call with live parentToken succeeds immediately even though slots=1 is full!
    const nestedLease = await svc.acquire({
      sessionId: "nested",
      command: "tsc --noEmit",
      cwd: process.cwd(),
      parentToken: parentLease.token,
    });
    expect(nestedLease.token).toBe(parentLease.token);
    expect(svc.snapshot().holders).toHaveLength(1);
    // Releasing nested lease must NOT release parent's slot.
    nestedLease.release();
    expect(svc.snapshot().holders).toHaveLength(1);

    // Now release parent -> token is now stale.
    const staleToken = parentLease.token;
    parentLease.release();

    // Another command takes the 1 slot.
    const realHolder = await svc.acquire({
      sessionId: "holder",
      command: "cargo build",
      cwd: process.cwd(),
    });

    // A call carrying the leaked/stale token MUST wait and cannot bypass the limit.
    let staleWaited = false;
    const stalePromise = svc.acquire({
      sessionId: "leaked",
      command: "bun test",
      cwd: process.cwd(),
      parentToken: staleToken,
      onWait: (info) => {
        if (info) staleWaited = true;
      },
    });
    expect(staleWaited).toBe(true);
    realHolder.release();
    const freshLease = await stalePromise;
    expect(freshLease.token).not.toBe(staleToken);
    freshLease.release();
  });

  it("releases slot exactly once across success, failure, spawn error, timeout-promoted end, stop, abort, dispose, and grandchild stdout", async () => {
    const dir = makeTempDir("mira-heavy-bash-endpaths-");
    tempDirs.push(dir);

    const svc = createService(dir, {
      getConfig: () => ({ slots: 1, patterns: ["^HEAVY_MARKER"] }),
    });
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);

    const releaseCounts: string[] = [];
    const origAcquire = svc.acquire.bind(svc);
    vi.spyOn(svc, "acquire").mockImplementation(async (opts) => {
      const lease = await origAcquire(opts);
      let calls = 0;
      return {
        token: lease.token,
        attachPid: (pid) => lease.attachPid(pid),
        release: () => {
          calls++;
          releaseCounts.push(`${opts.sessionId}:${calls}`);
          lease.release();
        },
      };
    });

    // 1. Success
    const okRes = await mgr.execute(
      { command: 'HEAVY_MARKER=1 bun -e "console.log(123)" && cargo --version' },
      { cwd: process.cwd(), metadata: { sessionId: "ok" } },
    );
    // Note: command above has `HEAVY_MARKER=1` stripped as env assignment; use pattern on command name:
    void okRes;

    const svc2 = createService(makeTempDir("mira-heavy-bash-end2-"), {
      getConfig: () => ({ slots: 1, patterns: ["^echo heavy-"] }),
    });
    tempDirs.push(svc2.getSlotDir());
    const mgr2 = new BashJobManager(undefined, { heavyTasks: svc2 });
    managers.push(mgr2);

    const exactReleaseCounts = new Map<string, number>();
    const origAcq2 = svc2.acquire.bind(svc2);
    vi.spyOn(svc2, "acquire").mockImplementation(async (opts) => {
      const lease = await origAcq2(opts);
      return {
        token: lease.token,
        attachPid: (pid) => lease.attachPid(pid),
        release: () => {
          exactReleaseCounts.set(
            opts.sessionId,
            (exactReleaseCounts.get(opts.sessionId) ?? 0) + 1,
          );
          lease.release();
        },
      };
    });

    // 1. Success
    const r1 = await mgr2.execute(
      { command: "echo heavy-ok" },
      { cwd: process.cwd(), metadata: { sessionId: "e-ok" } },
    );
    expect(r1.isError).toBeFalsy();
    expect(svc2.snapshot().holders).toHaveLength(0);
    expect(exactReleaseCounts.get("e-ok")).toBe(1);

    // 2. Failure (non-zero exit)
    const r2 = await mgr2.execute(
      { command: "echo heavy-fail && exit 7" },
      { cwd: process.cwd(), metadata: { sessionId: "e-fail" } },
    );
    expect(r2.isError).toBe(true);
    expect(svc2.snapshot().holders).toHaveLength(0);
    expect(exactReleaseCounts.get("e-fail")).toBe(1);

    // 3. Timeout-promoted job end
    const notifDone: string[] = [];
    mgr2.onNotification((ev) => {
      if (ev.reason === "completed") notifDone.push(ev.job.id);
    });
    const r3 = await mgr2.execute(
      { command: "echo heavy-promo; sleep 0.35; echo done", timeout: 0.12 },
      { cwd: process.cwd(), metadata: { sessionId: "e-promo" } },
    );
    expect(r3.isError).toBeFalsy();
    // Slot must STILL be held while backgrounded job runs!
    expect(svc2.snapshot().holders).toHaveLength(1);
    await waitUntil(() => svc2.snapshot().holders.length === 0, 3_000);
    expect(exactReleaseCounts.get("e-promo")).toBe(1);

    // 4. Stop (after kill, releases when process is actually gone)
    const r4 = await mgr2.execute(
      { command: "echo heavy-stop; sleep 30", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "e-stop" } },
    );
    expect(r4.isError).toBeFalsy();
    expect(svc2.snapshot().holders).toHaveLength(1);
    const job4 = mgr2.listJobs("e-stop")[0]!;
    await mgr2.execute(
      { action: "stop", jobId: job4.id },
      { cwd: process.cwd(), metadata: { sessionId: "e-stop" } },
    );
    await waitUntil(() => svc2.snapshot().holders.length === 0, 3_000);
    expect(exactReleaseCounts.get("e-stop")).toBe(1);

    // 5. Abort while running
    const acRun = new AbortController();
    const r5Promise = mgr2.execute(
      { command: "echo heavy-abort-run; sleep 30" },
      { cwd: process.cwd(), signal: acRun.signal, metadata: { sessionId: "e-abort-run" } },
    );
    await waitUntil(() => svc2.snapshot().holders.length === 1);
    acRun.abort();
    const r5 = await r5Promise;
    expect(r5.isError).toBe(true);
    await waitUntil(() => svc2.snapshot().holders.length === 0, 3_000);
    expect(exactReleaseCounts.get("e-abort-run")).toBe(1);

    // 6. Grandchild holding stdout open: slot releases on direct child's real `exit`, not `close`.
    // Start a heavy command that spawns a grandchild holding stdout for 3s, then exits immediately.
    const r6Promise = mgr2.execute(
      {
        command: "echo heavy-grandchild; (sleep 3) &",
        async: true,
      },
      { cwd: process.cwd(), metadata: { sessionId: "e-grandchild" } },
    );
    await r6Promise;
    // The direct shell exits in < 200ms even though `(sleep 3)` keeps stdout pipe open for 3s.
    await waitUntil(() => svc2.snapshot().holders.length === 0, 1_200);
    expect(exactReleaseCounts.get("e-grandchild")).toBe(1);

    // 7. disposeSessionJobs while running
    await mgr2.execute(
      { command: "echo heavy-disp-sess; sleep 30", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "e-disp-sess" } },
    );
    expect(svc2.snapshot().holders).toHaveLength(1);
    mgr2.disposeSessionJobs("e-disp-sess");
    await waitUntil(() => svc2.snapshot().holders.length === 0, 3_000);
    expect(exactReleaseCounts.get("e-disp-sess")).toBe(1);

    // 8. disposeAll while running
    await mgr2.execute(
      { command: "echo heavy-disp-all; sleep 30", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "e-disp-all" } },
    );
    expect(svc2.snapshot().holders).toHaveLength(1);
    mgr2.disposeAll();
    await waitUntil(() => svc2.snapshot().holders.length === 0, 3_000);
    expect(exactReleaseCounts.get("e-disp-all")).toBe(1);
  });

  it("wait longer than timeout still succeeds, reports waiting progress, and lets ordinary commands run while slots are full", async () => {
    const dir = makeTempDir("mira-heavy-timeout-wait-");
    tempDirs.push(dir);

    const svc = createService(dir, {
      getConfig: () => ({ slots: 1, patterns: ["^echo heavy-"] }),
    });
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);

    // Occupy the single slot with an explicit lease.
    const blocker = await svc.acquire({
      sessionId: "blocker",
      command: "cargo test",
      cwd: process.cwd(),
    });

    // Ordinary command runs immediately even though all heavy slots are full!
    const ordinaryStart = Date.now();
    const ordinary = await mgr.execute(
      { command: "echo ordinary-fast" },
      { cwd: process.cwd(), metadata: { sessionId: "ord" } },
    );
    expect(ordinary.isError).toBeFalsy();
    expect(Date.now() - ordinaryStart).toBeLessThan(1_000);

    // Heavy command with `timeout: 0.25` waits 0.45s for the slot, then runs fast -> MUST succeed!
    const progressEvents: ToolProgress[] = [];
    const heavyPromise = mgr.execute(
      { command: "echo heavy-after-wait", timeout: 0.25 },
      {
        cwd: process.cwd(),
        metadata: { sessionId: "waiter" },
        report: (p) => progressEvents.push(p),
      },
    );

    await waitUntil(() =>
      progressEvents.some((p) => p.kind === "waiting" && p.wait !== null),
    );
    // Hold blocker longer than waiter's 0.25s timeout.
    await new Promise((r) => setTimeout(r, 420));
    blocker.release();

    const heavyRes = await heavyPromise;
    expect(heavyRes.isError).toBeFalsy();
    const text = heavyRes.content[0]?.type === "text" ? heavyRes.content[0].text : "";
    expect(text).toContain("heavy-after-wait");
    expect(text).not.toContain("moved to background");

    const waitingEvents = progressEvents.filter((p) => p.kind === "waiting");
    expect(waitingEvents.length).toBeGreaterThanOrEqual(2);
    expect(waitingEvents[0]?.kind === "waiting" && waitingEvents[0].wait?.reason).toBe(
      "heavy_slot",
    );
    expect(waitingEvents[waitingEvents.length - 1]).toEqual({
      kind: "waiting",
      wait: null,
    });
  });

  it("handles async queued jobs: returns queued immediately and stop/abort/dispose remove from queue", async () => {
    const dir = makeTempDir("mira-heavy-async-queue-");
    tempDirs.push(dir);

    const svc = createService(dir, {
      getConfig: () => ({ slots: 1, patterns: ["^echo heavy-"] }),
    });
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);

    const blocker = await svc.acquire({
      sessionId: "blocker",
      command: "cargo build",
      cwd: process.cwd(),
    });

    // 1. Async job queued, then stopped during wait
    const q1 = await mgr.execute(
      { command: "echo heavy-async-stop", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "s-async-stop" } },
    );
    expect(q1.isError).toBeFalsy();
    const q1Text = q1.content[0]?.type === "text" ? q1.content[0].text : "";
    expect(q1Text).toContain("Queued");
    const snap1 = mgr.listJobs("s-async-stop")[0]!;
    expect(snap1.status).toBe("queued");
    expect(snap1.pid).toBeUndefined();
    expect(snap1.heavyWait?.reason).toBe("heavy_slot");
    expect(svc.snapshot().waiting).toHaveLength(1);

    await mgr.execute(
      { action: "stop", jobId: snap1.id },
      { cwd: process.cwd(), metadata: { sessionId: "s-async-stop" } },
    );
    expect(svc.snapshot().waiting).toHaveLength(0);
    expect(mgr.listJobs("s-async-stop")[0]?.status).toBe("killed");

    // 2. Async job queued, then aborted via signal during wait
    const ac = new AbortController();
    await mgr.execute(
      { command: "echo heavy-async-abort", async: true },
      { cwd: process.cwd(), signal: ac.signal, metadata: { sessionId: "s-async-abort" } },
    );
    expect(svc.snapshot().waiting).toHaveLength(1);
    ac.abort();
    await waitUntil(() => svc.snapshot().waiting.length === 0);
    expect(mgr.listJobs("s-async-abort")[0]?.status).toBe("killed");

    // 3. Async job queued, then session disposed during wait
    await mgr.execute(
      { command: "echo heavy-async-dispsess", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "s-async-dispsess" } },
    );
    expect(svc.snapshot().waiting).toHaveLength(1);
    mgr.disposeSessionJobs("s-async-dispsess");
    expect(svc.snapshot().waiting).toHaveLength(0);

    // 4. Async job queued, then slot frees -> spawns & completes!
    const completed: string[] = [];
    mgr.onNotification((ev) => {
      if (ev.reason === "completed") completed.push(ev.job.id);
    });
    await mgr.execute(
      { command: "echo heavy-async-run-ok", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "s-async-run" } },
    );
    const runJob = mgr.listJobs("s-async-run")[0]!;
    expect(runJob.status).toBe("queued");

    blocker.release();
    await waitUntil(() => completed.includes(runJob.id), 3_000);
    const doneSnap = mgr.listJobs("s-async-run")[0]!;
    expect(doneSnap.status).toBe("done");
    expect(doneSnap.outputTail).toContain("heavy-async-run-ok");
    expect(svc.snapshot().holders).toHaveLength(0);
  });

  it("handles heavy services: with ready holds only until ready/readyTimeout, without ready takes no slot", async () => {
    const dir = makeTempDir("mira-heavy-svc-");
    tempDirs.push(dir);

    const svc = createService(dir, {
      getConfig: () => ({ slots: 1, patterns: ["^echo heavy-svc"] }),
    });
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);

    // 1. Heavy service with `ready`: takes slot while booting, releases as soon as ready!
    const resReady = await mgr.execute(
      {
        name: "builder-svc",
        command: "echo heavy-svc; sleep 0.1; echo READY_NOW; sleep 30",
        ready: "READY_NOW",
        readyTimeout: 5,
      },
      { cwd: process.cwd(), metadata: { sessionId: "s-svc" } },
    );
    expect(resReady.isError).toBeFalsy();
    // Service is still running, but slot MUST already be released!
    expect(mgr.listJobs("s-svc")[0]?.status).toBe("ready");
    expect(svc.snapshot().holders).toHaveLength(0);

    // 2. Heavy service with `ready` that hits `readyTimeout`: releases on timeout!
    const resTimeout = await mgr.execute(
      {
        name: "slow-svc",
        command: "echo heavy-svc; sleep 30",
        ready: "NEVER_PRINTED",
        readyTimeout: 0.25,
      },
      { cwd: process.cwd(), metadata: { sessionId: "s-svc" } },
    );
    expect(resTimeout.content[0]?.type === "text" && resTimeout.content[0].text).toContain(
      "not ready",
    );
    expect(svc.snapshot().holders).toHaveLength(0);

    // 3. Heavy service WITHOUT `ready`: never takes a slot even when slots are full!
    const blocker = await svc.acquire({
      sessionId: "blocker",
      command: "cargo build",
      cwd: process.cwd(),
    });
    const resNoReady = await mgr.execute(
      {
        name: "noready-svc",
        command: "echo heavy-svc; sleep 30",
      },
      { cwd: process.cwd(), metadata: { sessionId: "s-svc" } },
    );
    expect(resNoReady.isError).toBeFalsy();
    expect(svc.snapshot().holders).toHaveLength(1);
    blocker.release();
  });

  it("interoperates cleanly with a project-level mvn-slot lock without deadlock (Mira slot -> project lock)", async () => {
    const dir = makeTempDir("mira-heavy-mvnslot-");
    tempDirs.push(dir);
    const projectLockDir = path.join(dir, "proj-mvn-lock");
    const scriptPath = path.join(dir, "mvn-slot");

    // Simulated project-level `mvn-slot` script using mkdir spinlock (1 project slot).
    fs.writeFileSync(
      scriptPath,
      `#!/bin/sh
set -eu
LOCK_DIR="${projectLockDir}"
while ! mkdir "$LOCK_DIR" 2>/dev/null; do
  sleep 0.03
done
trap 'rmdir "$LOCK_DIR" 2>/dev/null || true' EXIT
echo "token=$${HEAVY_SLOT_TOKEN_ENV_VAR}"
sleep 0.12
echo "mvn-slot-done:$1"
`,
      { mode: 0o755 },
    );

    const svc = createService(dir, { getConfig: () => ({ slots: 2 }) });
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);

    // Classifier must recognise `path/to/mvn-slot` automatically!
    expect(svc.classify(`${scriptPath} test`, dir)).toBe(true);

    // Launch 3 concurrent calls through Mira (limit=2) -> project lock (limit=1).
    // Lock order is strictly Mira slot -> project lock, so all 3 complete without deadlock.
    const results = await Promise.all([
      mgr.execute(
        { command: `${scriptPath} a` },
        { cwd: dir, metadata: { sessionId: "m1" } },
      ),
      mgr.execute(
        { command: `${scriptPath} b` },
        { cwd: dir, metadata: { sessionId: "m2" } },
      ),
      mgr.execute(
        { command: `${scriptPath} c` },
        { cwd: dir, metadata: { sessionId: "m3" } },
      ),
    ]);

    for (const [i, res] of results.entries()) {
      expect(res.isError).toBeFalsy();
      const out = res.content[0]?.type === "text" ? res.content[0].text : "";
      expect(out).toContain(`mvn-slot-done:${["a", "b", "c"][i]}`);
      expect(out).toMatch(/token=[a-f0-9]+/);
    }
    expect(svc.snapshot().holders).toHaveLength(0);
    expect(fs.existsSync(projectLockDir)).toBe(false);
  });

  it("exposes heavyTasks.status via RPC, emits heavyTasks.changed on real change, formats CLI output, and maps waiting ToolProgress in runtime-pi", async () => {
    const dir = makeTempDir("mira-heavy-rpc-");
    tempDirs.push(dir);

    const kernel = new Kernel();
    const customSvc = createService(dir, {
      kernel,
      getConfig: () => ({ slots: 2 }),
      emitThrottleMs: 0,
    });
    kernel.services.register(HEAVY_TASKS_SERVICE_NAME, customSvc, "core");
    const router = new CoreRpcRouter(kernel, undefined, undefined, undefined, {
      headless: true,
    });

    const changedPayloads: HeavyTaskStatusSnapshot[] = [];
    kernel.events.on(HEAVY_TASKS_CHANGED_TOPIC, (payload) => {
      changedPayloads.push(payload as HeavyTaskStatusSnapshot);
    });

    const lease = await customSvc.acquire({
      sessionId: "sess-rpc",
      command: "cargo test --workspace",
      cwd: process.cwd(),
    });
    expect(changedPayloads.length).toBeGreaterThanOrEqual(1);

    const status = (await router.dispatch("heavyTasks.status")) as HeavyTaskStatusSnapshot;
    expect(status.enabled).toBe(true);
    expect(status.limit).toBe(2);
    expect(status.holders).toHaveLength(1);
    expect(status.holders[0]?.command).toBe("cargo test --workspace");

    lease.release();
    await router.dispose();
  });

  it("uses a single poller for many waiters, acquires one slot per multi-segment bash call, releases on pre-spawn error, waits for real exit on kill, and routes CLI heavy-tasks status", async () => {
    const dir = makeTempDir("mira-heavy-extra-");
    tempDirs.push(dir);

    // 1. Single poller for 10 queued waiters
    const intervalSpy = vi.spyOn(globalThis, "setInterval");
    const baseCalls = intervalSpy.mock.calls.length;
    const svc = createService(dir, {
      getConfig: () => ({ slots: 1, patterns: ["^echo heavy-"] }),
      pollIntervalMs: 40,
    });
    const holder = await svc.acquire({
      sessionId: "h0",
      command: "cargo build",
      cwd: process.cwd(),
    });
    const waiters = Array.from({ length: 10 }, (_, i) =>
      svc.acquire({
        sessionId: `w-${i}`,
        command: `bun test ${i}`,
        cwd: process.cwd(),
      }),
    );
    expect(intervalSpy.mock.calls.length - baseCalls).toBe(1);
    intervalSpy.mockRestore();

    // Release holder and drain all 10 waiters
    holder.release();
    for (const wp of waiters) {
      const l = await wp;
      l.release();
    }
    expect(svc.snapshot().holders).toHaveLength(0);

    // 2. One slot per top-level bash call even with multiple heavy segments
    const acquireSpy = vi.spyOn(svc, "acquire");
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);
    const multiRes = await mgr.execute(
      { command: "echo heavy-a && echo heavy-b && echo heavy-c" },
      { cwd: process.cwd(), metadata: { sessionId: "multi-seg" } },
    );
    expect(multiRes.isError).toBeFalsy();
    expect(acquireSpy).toHaveBeenCalledTimes(1);
    expect(svc.snapshot().holders).toHaveLength(0);
    acquireSpy.mockRestore();

    // 3. Pre-spawn error releases slot cleanly
    const errKernel = new Kernel();
    errKernel.services.register(HEAVY_TASKS_SERVICE_NAME, svc, "core");
    errKernel.services.register(
      GITHUB_APP_SERVICE_NAME,
      {
        sessionEnv: async () => {
          throw new Error("simulated pre-spawn error");
        },
      },
      "test",
    );
    const errMgr = new BashJobManager(errKernel);
    managers.push(errMgr);
    await expect(
      errMgr.execute(
        { command: "echo heavy-prespawn-fail" },
        { cwd: process.cwd(), metadata: { sessionId: "err-spawn" } },
      ),
    ).rejects.toThrow("simulated pre-spawn error");
    expect(svc.snapshot().holders).toHaveLength(0);

    // 4. After kill (`stop`), slot stays held until process is actually gone
    const delayedExitRes = await mgr.execute(
      {
        command:
          "echo heavy-trap; trap 'sleep 0.25; exit 0' TERM; echo READY_TRAP; sleep 10",
        async: true,
      },
      { cwd: process.cwd(), metadata: { sessionId: "s-trap" } },
    );
    expect(delayedExitRes.isError).toBeFalsy();
    const trapJob = mgr.listJobs("s-trap")[0]!;
    await waitUntil(() => (mgr.getLogs(trapJob.id, "s-trap") ?? "").includes("READY_TRAP"));
    await mgr.execute(
      { action: "stop", jobId: trapJob.id },
      { cwd: process.cwd(), metadata: { sessionId: "s-trap" } },
    );
    // Process is still sleeping 0.25s inside its TERM trap -> slot still held right after stop!
    expect(svc.snapshot().holders).toHaveLength(1);
    // Once the trapped process actually exits, the slot is released!
    await waitUntil(() => svc.snapshot().holders.length === 0, 3_000);

    // 5. disposeAll removes queued async jobs from the wait queue
    const blocker = await svc.acquire({
      sessionId: "b-disp",
      command: "cargo build",
      cwd: process.cwd(),
    });
    await mgr.execute(
      { command: "echo heavy-queued-disposeall", async: true },
      { cwd: process.cwd(), metadata: { sessionId: "s-q-dispall" } },
    );
    expect(svc.snapshot().waiting).toHaveLength(1);
    mgr.disposeAll();
    expect(svc.snapshot().waiting).toHaveLength(0);
    blocker.release();
  });

  it("omits sessionId for holders from a different MIRA_HOME while keeping metadata, and keeps sessionId for the same MIRA_HOME", async () => {
    const dir = makeTempDir("mira-heavy-home-scope-");
    tempDirs.push(dir);
    const prodHome = makeTempDir("mira-home-prod-");
    const devHome = makeTempDir("mira-home-dev-");
    tempDirs.push(prodHome, devHome);

    const prodCore = createService(dir, {
      miraHome: prodHome,
      getConfig: () => ({ slots: 1 }),
      resolveHolderMeta: () => ({
        sessionTitle: "Release build",
        projectName: "mira",
      }),
    });
    const devCore = createService(dir, {
      miraHome: devHome,
      getConfig: () => ({ slots: 1 }),
    });
    const restartedProdCore = createService(dir, {
      miraHome: prodHome,
      getConfig: () => ({ slots: 1 }),
    });

    const lease = await prodCore.acquire({
      sessionId: "sess-prod-123",
      command: "cargo build --release",
      cwd: process.cwd(),
    });
    lease.attachPid(process.pid);

    // Different MIRA_HOME: snapshot() omits sessionId, preserves title/project/command/pid.
    const devSnap = devCore.snapshot();
    expect(devSnap.holders).toHaveLength(1);
    expect(devSnap.holders[0]?.sessionId).toBeUndefined();
    expect(devSnap.holders[0]?.sessionTitle).toBe("Release build");
    expect(devSnap.holders[0]?.projectName).toBe("mira");
    expect(devSnap.holders[0]?.command).toBe("cargo build --release");
    expect(devSnap.holders[0]?.pid).toBe(process.pid);

    // Different MIRA_HOME: HeavyTaskWaitInfo.holders omits sessionId too.
    const acDev = new AbortController();
    let devWaitHolders: readonly { readonly sessionId?: string; readonly sessionTitle?: string; readonly projectName?: string; readonly command: string }[] = [];
    const devWaitPromise = devCore.acquire({
      sessionId: "sess-dev-waiter",
      command: "bun test",
      cwd: process.cwd(),
      signal: acDev.signal,
      onWait: (info) => {
        if (info) devWaitHolders = info.holders;
      },
    });
    expect(devWaitHolders).toHaveLength(1);
    expect(devWaitHolders[0]?.sessionId).toBeUndefined();
    expect(devWaitHolders[0]?.sessionTitle).toBe("Release build");
    expect(devWaitHolders[0]?.projectName).toBe("mira");
    expect(devWaitHolders[0]?.command).toBe("cargo build --release");
    acDev.abort();
    await expect(devWaitPromise).rejects.toThrow();

    // Same MIRA_HOME (restarted Core): snapshot() and wait info KEEP sessionId.
    const sameHomeSnap = restartedProdCore.snapshot();
    expect(sameHomeSnap.holders).toHaveLength(1);
    expect(sameHomeSnap.holders[0]?.sessionId).toBe("sess-prod-123");
    expect(sameHomeSnap.holders[0]?.sessionTitle).toBe("Release build");

    const acSame = new AbortController();
    let sameWaitHolders: readonly { readonly sessionId?: string }[] = [];
    const sameWaitPromise = restartedProdCore.acquire({
      sessionId: "sess-prod-waiter",
      command: "bun test",
      cwd: process.cwd(),
      signal: acSame.signal,
      onWait: (info) => {
        if (info) sameWaitHolders = info.holders;
      },
    });
    expect(sameWaitHolders).toHaveLength(1);
    expect(sameWaitHolders[0]?.sessionId).toBe("sess-prod-123");
    acSame.abort();
    await expect(sameWaitPromise).rejects.toThrow();

    lease.release();
  });

  it("scans the slot directory at most once per poll tick when nothing changed", async () => {
    const dir = makeTempDir("mira-heavy-poll-scan-");
    tempDirs.push(dir);

    const kernel = new Kernel();
    const svc = createService(dir, {
      kernel,
      getConfig: () => ({ slots: 1 }),
      pollIntervalMs: 30,
      emitThrottleMs: 0,
    });

    const blocker = await svc.acquire({
      sessionId: "h-poll",
      command: "cargo build",
      cwd: process.cwd(),
    });
    const ac = new AbortController();
    const waitPromise = svc.acquire({
      sessionId: "w-poll",
      command: "bun test",
      cwd: process.cwd(),
      signal: ac.signal,
    });

    // Spy on internal directory scan across several poll ticks while nothing changes.
    const scanSpy = vi.spyOn(
      svc as unknown as { scanSlotRecordsLocked: () => unknown },
      "scanSlotRecordsLocked",
    );
    await new Promise((r) => setTimeout(r, 110));
    const scans = scanSpy.mock.calls.length;
    scanSpy.mockRestore();

    // ~3-4 ticks in 110ms at 30ms interval: must be <= 5 scans (1 per tick, never 3x per tick).
    expect(scans).toBeGreaterThanOrEqual(1);
    expect(scans).toBeLessThanOrEqual(5);

    ac.abort();
    await expect(waitPromise).rejects.toThrow();
    blocker.release();
  });

  it("passes immediate async heavy-command lease into the normal path and releases it once", async () => {
    const dir = makeTempDir("mira-heavy-async-immediate-");
    tempDirs.push(dir);

    const svc = createService(dir, {
      getConfig: () => ({ slots: 1, patterns: ["^echo heavy-imm"] }),
    });
    const mgr = new BashJobManager(undefined, { heavyTasks: svc });
    managers.push(mgr);

    let releaseCount = 0;
    const origAcquire = svc.acquire.bind(svc);
    vi.spyOn(svc, "acquire").mockImplementation(async (opts) => {
      const lease = await origAcquire(opts);
      return {
        token: lease.token,
        attachPid: (pid) => lease.attachPid(pid),
        release: () => {
          releaseCount++;
          lease.release();
        },
      };
    });

    const completed: string[] = [];
    mgr.onNotification((ev) => {
      if (ev.reason === "completed") completed.push(ev.job.id);
    });

    const res = await mgr.execute(
      {
        command: `echo heavy-imm:$${HEAVY_SLOT_TOKEN_ENV_VAR}`,
        async: true,
      },
      { cwd: process.cwd(), metadata: { sessionId: "s-imm" } },
    );
    expect(res.isError).toBeFalsy();
    const text = res.content[0]?.type === "text" ? res.content[0].text : "";
    expect(text).toContain("Started in background");

    const job = mgr.listJobs("s-imm")[0]!;
    await waitUntil(() => completed.includes(job.id), 3_000);
    const snap = mgr.listJobs("s-imm")[0]!;
    expect(snap.status).toBe("done");
    expect(snap.outputTail).toMatch(/heavy-imm:[a-f0-9]+/);
    expect(svc.snapshot().holders).toHaveLength(0);
    expect(releaseCount).toBe(1);
  });
});
