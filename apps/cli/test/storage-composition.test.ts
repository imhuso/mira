import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { measurePathSize } from "@mira/app";
import type {
  CallerContext,
  StorageOverview,
  StoragePreview,
  StorageRun,
} from "@mira/ui-api";
import { afterEach, describe, expect, it } from "vitest";
import { startCore, type MiraCoreHandle } from "../src/index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const DESKTOP_USER: CallerContext = { kind: "local", surface: "desktop-ui" };

const tempDirs: string[] = [];
const handles: MiraCoreHandle[] = [];
const originalMiraHome = process.env.MIRA_HOME;
const originalMiraConfigPath = process.env.MIRA_CONFIG_PATH;

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function setAge(targetPath: string, ageMs: number): void {
  const past = new Date(Date.now() - ageMs);
  fs.utimesSync(targetPath, past, past);
}

interface PiSessionInner {
  readonly session: {
    readonly sessionManager: {
      appendMessage(msg: Record<string, unknown>): void;
      buildSessionContext(): { readonly messages: readonly { readonly role: string }[] };
    };
  };
}

function findJsonlFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (cur: string) => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) out.push(full);
    }
  };
  walk(dir);
  return out;
}

afterEach(async () => {
  while (handles.length > 0) {
    try {
      await handles.pop()!.dispose();
    } catch {
      // ignore teardown errors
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

describe("storage composition wiring (Pi, Dim, Agy + Core)", () => {
  it("cleans real orphan Pi session files, keeps and resumes referenced sessions (including runtimeSessionId !== id), accounts pi/ remainder in other, and never double-counts Dim/Agy install leftovers", async () => {
    const miraHome = makeTempDir("mira-storage-comp-");
    const projectCwd = makeTempDir("mira-storage-proj-");
    process.env.MIRA_HOME = miraHome;

    const configPath = path.join(miraHome, "plugins.yml");
    const miraConfigPath = path.join(miraHome, "config.yml");
    const storePath = path.join(miraHome, "state.sqlite");
    fs.writeFileSync(miraConfigPath, "language: en\n", "utf8");

    const core = await startCore({
      headless: true,
      listen: false,
      runFilePath: false,
      lockFilePath: false,
      externalPluginDirs: false,
      configPath,
      miraConfigPath,
      storePath,
    });
    handles.push(core);

    const piRuntime = core.runtimes.get("pi");
    expect(piRuntime).toBeDefined();

    // 1. Create three real Pi session files on disk under <miraHome>/pi/sessions/
    const piSessionsDir = path.join(miraHome, "pi", "sessions");
    const oldMs = Date.now() - 10 * DAY_MS;

    const createRealPiFile = async (promptText: string) => {
      const before = new Set(findJsonlFiles(piSessionsDir));
      const rtSession = await piRuntime!.createSession({
        cwd: projectCwd,
        tools: [],
        mcpServers: [],
        skills: [],
        contextFiles: [],
      });
      const rtSid = rtSession.ref.sessionId;
      (rtSession as unknown as PiSessionInner).session.sessionManager.appendMessage({
        role: "user",
        content: promptText,
        timestamp: oldMs,
      });
      await rtSession.dispose();
      const after = findJsonlFiles(piSessionsDir);
      const createdFile = after.find((f) => !before.has(f));
      expect(createdFile).toBeDefined();
      setAge(createdFile!, 10 * DAY_MS);
      return { rtSid, filePath: createdFile! };
    };

    const orphanPi = await createRealPiFile("orphan conversation");
    const sameIdPi = await createRealPiFile("same-id active conversation");
    const diffIdPi = await createRealPiFile("forked runtimeSessionId conversation");

    // Register two Mira sessions in SessionService:
    // - one whose id === runtimeSessionId (sameIdPi)
    // - one whose runtimeSessionId !== id (diffIdPi)
    const internalSessions = (
      core.sessions as unknown as { sessions: Map<string, Record<string, unknown>> }
    ).sessions;
    const baseManaged = (id: string, runtimeSessionId?: string) => ({
      id,
      runtimeId: "pi",
      ...(runtimeSessionId ? { runtimeSessionId } : {}),
      cwd: projectCwd,
      projectCwd,
      createdAt: oldMs,
      lastActiveAt: oldMs,
      status: "idle",
      modelSource: "auto",
      thinkingSource: "settings",
      permissionMode: "default",
      permissionSource: "settings",
      activity: { state: "idle", since: oldMs, lastEventAt: oldMs },
      hasActivity: true,
      pinned: false,
      archived: false,
      pendingApprovals: new Set(),
      pendingApprovalDetails: new Map(),
      pendingAsks: new Set(),
      queuedPrompts: [],
      checkpoints: [],
    });
    internalSessions.set(sameIdPi.rtSid, baseManaged(sameIdPi.rtSid));
    internalSessions.set(
      "mira_sess_with_different_rt_id",
      baseManaged("mira_sess_with_different_rt_id", diffIdPi.rtSid),
    );

    // 2. Create non-session files under pi/ (must belong in `other`, never in `runtime-pi`)
    const piAuthPath = path.join(miraHome, "pi", "auth.json");
    fs.writeFileSync(piAuthPath, '{"token":"keep-me"}', "utf8");
    const piAuthBytes = fs.statSync(piAuthPath).size;

    // 3. Create Dim & Agy files including old install leftovers (>24h)
    const dimBinFile = path.join(miraHome, "runtimes", "dim", "bin", "dimcode");
    const dimLeftoverDir = path.join(miraHome, "runtimes", "dim", ".install-old");
    const dimLeftoverFile = path.join(dimLeftoverDir, "archive.tgz");
    fs.mkdirSync(path.dirname(dimBinFile), { recursive: true });
    fs.mkdirSync(dimLeftoverDir, { recursive: true });
    fs.writeFileSync(dimBinFile, "D".repeat(1000), "utf8");
    fs.writeFileSync(dimLeftoverFile, "L".repeat(300), "utf8");
    setAge(dimLeftoverDir, 3 * DAY_MS);

    const agyDataFile = path.join(
      miraHome,
      "runtimes",
      "agy",
      "antigravity-acp",
      "brain.dat",
    );
    const agyLeftoverDir = path.join(miraHome, "runtimes", "agy", ".bin-old-1");
    const agyLeftoverFile = path.join(agyLeftoverDir, "oldbin");
    fs.mkdirSync(path.dirname(agyDataFile), { recursive: true });
    fs.mkdirSync(agyLeftoverDir, { recursive: true });
    fs.writeFileSync(agyDataFile, "A".repeat(500), "utf8");
    fs.writeFileSync(agyLeftoverFile, "B".repeat(200), "utf8");
    setAge(agyLeftoverDir, 3 * DAY_MS);

    // 4. Overview: check all areas, usage-only Dim/Agy, pi/ remainder in `other`, and ZERO double-counting
    core.router.storage.getOverview({ refresh: true });
    const overview: StorageOverview =
      await core.router.storage.waitForOverviewScan();

    const areaById = new Map(overview.areas.map((a) => [a.id, a]));
    expect(areaById.has("runtime-pi")).toBe(true);
    expect(areaById.has("runtime-dim")).toBe(true);
    expect(areaById.has("runtime-agy")).toBe(true);
    expect(areaById.has("runtimes-install")).toBe(true);
    expect(areaById.has("other")).toBe(true);

    // Dim and Agy report usage only (no categories of their own)
    expect(
      overview.categories.filter((c) => c.areaId === "runtime-dim"),
    ).toEqual([]);
    expect(
      overview.categories.filter((c) => c.areaId === "runtime-agy"),
    ).toEqual([]);

    // Exact byte checks without double-counting
    const actualPiSessionsBytes = await measurePathSize(piSessionsDir);
    expect(areaById.get("runtime-pi")?.bytes).toBe(actualPiSessionsBytes);
    expect(areaById.get("runtime-dim")?.bytes).toBe(1300);
    expect(areaById.get("runtime-agy")?.bytes).toBe(700);
    // runtimes-install must exclude dim & agy roots so install leftovers are NOT double-counted
    expect(areaById.get("runtimes-install")?.bytes).toBe(0);
    // `other` must include pi/auth.json + config.yml (and NOT pi/sessions or runtimes/*)
    expect(areaById.get("other")?.bytes).toBeGreaterThanOrEqual(piAuthBytes);

    // Total across all areas matches actual disk size of MIRA_HOME (no double counting!)
    const actualHomeBytes = await measurePathSize(miraHome);
    const sumAreas = overview.areas.reduce((acc, a) => acc + (a.bytes ?? 0), 0);
    expect(overview.totalBytes).toBe(sumAreas);
    expect(overview.totalBytes).toBe(actualHomeBytes);

    // 5. Preview & confirmed clean of real Pi orphan session files
    const piPreview = (await core.router.dispatch(
      "storage.preview",
      {
        categories: ["runtime-pi.orphan-sessions"],
        olderThanDays: 1,
      },
      DESKTOP_USER,
    )) as StoragePreview;
    expect(piPreview.requiresPermanentConfirmation).toBe(true);
    const piCat = piPreview.categories[0]!;
    expect(piCat.itemCount).toBe(1);
    expect(piCat.items[0]!.id).toContain(path.basename(orphanPi.filePath));
    expect(piCat.kept.some((k) => k.id.includes(path.basename(sameIdPi.filePath)) && k.reason === "has_session")).toBe(true);
    expect(piCat.kept.some((k) => k.id.includes(path.basename(diffIdPi.filePath)) && k.reason === "has_session")).toBe(true);

    const piRun = (await core.router.dispatch(
      "storage.clean",
      {
        planId: piPreview.planId,
        confirmPermanent: true,
      },
      DESKTOP_USER,
    )) as StorageRun;
    expect(piRun.state).toBe("running");
    const piDone = await core.router.storage.waitForActiveRun();
    expect(piDone?.state).toBe("done");
    expect(piDone?.removed).toBe(1);
    expect(piDone?.failed).toBe(0);

    // Orphan deleted; both referenced files and pi/auth.json kept
    expect(fs.existsSync(orphanPi.filePath)).toBe(false);
    expect(fs.existsSync(sameIdPi.filePath)).toBe(true);
    expect(fs.existsSync(diffIdPi.filePath)).toBe(true);
    expect(fs.existsSync(piAuthPath)).toBe(true);

    // 6. Both remaining sessions still resume cleanly with their history intact!
    for (const [rtSid, expectedPrompt] of [
      [sameIdPi.rtSid, "same-id active conversation"],
      [diffIdPi.rtSid, "forked runtimeSessionId conversation"],
    ] as const) {
      const resumed = await piRuntime!.resumeSession(
        { runtimeId: "pi", sessionId: rtSid, cwd: projectCwd },
        {
          cwd: projectCwd,
          tools: [],
          mcpServers: [],
          skills: [],
          contextFiles: [],
        },
      );
      expect(resumed.ref.sessionId).toBe(rtSid);
      const ctx = (
        resumed as unknown as PiSessionInner
      ).session.sessionManager.buildSessionContext();
      expect(ctx.messages.length).toBe(1);
      expect(ctx.messages[0]?.role).toBe("user");
      expect(JSON.stringify(ctx.messages[0])).toContain(expectedPrompt);
      await resumed.dispose();
    }

    // 7. Dim & Agy install leftovers are still cleaned by Core's `runtimes.leftovers` category
    const rtPreview = (await core.router.dispatch(
      "storage.preview",
      { categories: ["runtimes.leftovers"] },
      DESKTOP_USER,
    )) as StoragePreview;
    expect(rtPreview.categories[0]!.items.map((i) => i.id).sort()).toEqual([
      "agy/.bin-old-1",
      "dim/.install-old",
    ]);
    await core.router.dispatch(
      "storage.clean",
      { planId: rtPreview.planId },
      DESKTOP_USER,
    );
    const rtDone = await core.router.storage.waitForActiveRun();
    expect(rtDone?.state).toBe("done");
    expect(rtDone?.removed).toBe(2);
    expect(fs.existsSync(dimLeftoverDir)).toBe(false);
    expect(fs.existsSync(agyLeftoverDir)).toBe(false);
    expect(fs.existsSync(dimBinFile)).toBe(true);
    expect(fs.existsSync(agyDataFile)).toBe(true);

    // Overview after leftovers cleanup stays exact with zero double-counting
    await core.router.storage.waitForOverviewScan();
    core.router.storage.getOverview({ refresh: true });
    const afterOverview = await core.router.storage.waitForOverviewScan();
    const afterById = new Map(afterOverview.areas.map((a) => [a.id, a]));
    expect(afterById.get("runtime-dim")?.bytes).toBe(1000);
    expect(afterById.get("runtime-agy")?.bytes).toBe(500);
    expect(afterById.get("runtimes-install")?.bytes).toBe(0);
    expect(afterById.get("runtime-pi")?.bytes).toBe(
      await measurePathSize(piSessionsDir),
    );
    const afterSum = afterOverview.areas.reduce(
      (acc, a) => acc + (a.bytes ?? 0),
      0,
    );
    expect(afterOverview.totalBytes).toBe(afterSum);
    expect(afterOverview.totalBytes).toBe(await measurePathSize(miraHome));
  });

  it("Item 2: keeps Pi and Dim homes under MIRA_HOME when a custom --config / MIRA_CONFIG_PATH points to an unrelated directory", async () => {
    const miraHome = makeTempDir("mira-item2-home-");
    const unrelatedDir = makeTempDir("mira-item2-custom-cfg-");
    process.env.MIRA_HOME = miraHome;

    const customPluginsPath = path.join(unrelatedDir, "plugins.yml");
    const customConfigPath = path.join(unrelatedDir, "config.yml");
    process.env.MIRA_CONFIG_PATH = customConfigPath;
    fs.writeFileSync(customConfigPath, "language: en\n", "utf8");

    // Seed unrelated directory with fake pi/, runtimes/dim/, tmp/, logs/
    const unrelatedPiFile = path.join(unrelatedDir, "pi", "sessions", "unrelated.jsonl");
    const unrelatedDimFile = path.join(unrelatedDir, "runtimes", "dim", "bin", "dimcode");
    const unrelatedTmpFile = path.join(unrelatedDir, "tmp", "unrelated.tmp");
    const unrelatedLogFile = path.join(unrelatedDir, "logs", "unrelated.log");
    for (const f of [unrelatedPiFile, unrelatedDimFile, unrelatedTmpFile, unrelatedLogFile]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, "UNRELATED-DATA", "utf8");
      setAge(f, 10 * DAY_MS);
    }

    // Seed real MIRA_HOME with dim data so we can confirm usage reads MIRA_HOME
    const realDimFile = path.join(miraHome, "runtimes", "dim", "bin", "dimcode");
    fs.mkdirSync(path.dirname(realDimFile), { recursive: true });
    fs.writeFileSync(realDimFile, "D".repeat(420), "utf8");

    const core = await startCore({
      headless: true,
      listen: false,
      runFilePath: false,
      lockFilePath: false,
      externalPluginDirs: false,
      configPath: customPluginsPath,
      miraConfigPath: customConfigPath,
      storePath: path.join(miraHome, "state.sqlite"),
    });
    handles.push(core);

    const piRt = core.runtimes.get("pi") as unknown as {
      storageArea: () => { roots: readonly string[] };
    };
    const dimRt = core.runtimes.get("dim") as unknown as {
      storageArea: () => { roots: readonly string[] };
    };
    expect(piRt.storageArea().roots[0]).toBe(path.join(miraHome, "pi", "sessions"));
    expect(dimRt.storageArea().roots[0]).toBe(path.join(miraHome, "runtimes", "dim"));

    core.router.storage.getOverview({ refresh: true });
    const overview = await core.router.storage.waitForOverviewScan();
    const areaById = new Map(overview.areas.map((a) => [a.id, a]));
    expect(areaById.get("runtime-dim")?.bytes).toBe(420);
    expect(areaById.get("tmp")?.bytes).toBe(0);
    expect(areaById.get("logs")?.bytes).toBe(0);

    const preview = (await core.router.dispatch(
      "storage.preview",
      { categories: ["tmp.files", "logs.files"], olderThanDays: 1 },
      DESKTOP_USER,
    )) as StoragePreview;
    expect(preview.itemCount).toBe(0);
  });
});
