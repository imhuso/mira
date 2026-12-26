import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type {
  StorageContext,
  StorageFs,
  StorageRemoveResult,
  StorageSessionRef,
  StorageSessionState,
} from "@mira/storage-api";
import { describe, expect, it } from "vitest";
import {
  createPiRuntime,
  createPiStorageArea,
  PI_MIN_SESSION_FILE_AGE_MS,
  PI_ORPHAN_SESSIONS_CATEGORY_ID,
  PI_STORAGE_AREA_ID,
  readPiSessionHeader,
} from "../src/index.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function makeSessionLine(
  id: string,
  opts?: { readonly cwd?: string; readonly parentSession?: string },
): string {
  return JSON.stringify({
    type: "session",
    version: 3,
    id,
    timestamp: new Date(NOW - 10 * DAY_MS).toISOString(),
    cwd: opts?.cwd ?? "/tmp/project",
    ...(opts?.parentSession ? { parentSession: opts.parentSession } : {}),
  });
}

function writeSessionFile(
  filePath: string,
  content: string,
  mtimeMs: number,
): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, "utf8");
  const sec = mtimeMs / 1000;
  fs.utimesSync(filePath, sec, sec);
}

async function dirSizeNoSymlinks(target: string): Promise<number> {
  let st: fs.Stats;
  try {
    st = await fs.promises.lstat(target);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return 0;
  if (st.isFile()) return st.size;
  if (!st.isDirectory()) return 0;
  let total = 0;
  for (const name of await fs.promises.readdir(target)) {
    total += await dirSizeNoSymlinks(path.join(target, name));
  }
  return total;
}

function createTestFs(allowedRoot: string): {
  readonly fs: StorageFs;
  readonly removedPaths: string[];
} {
  const removedPaths: string[] = [];
  const resolvedRoot = path.resolve(allowedRoot);

  const storageFs: StorageFs = {
    async size(targetPath: string): Promise<number> {
      return dirSizeNoSymlinks(targetPath);
    },
    async remove(targetPath: string): Promise<StorageRemoveResult> {
      const resolved = path.resolve(targetPath);
      const rel = path.relative(resolvedRoot, resolved);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
        return { status: "skipped", reason: "outside_root" };
      }
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(resolved);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
          return { status: "skipped", reason: "already_gone" };
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        return { status: "skipped", reason: "symlink" };
      }
      await fs.promises.unlink(resolved);
      removedPaths.push(resolved);
      return { status: "removed", freedBytes: st.size };
    },
  };

  return { fs: storageFs, removedPaths };
}

function makeCtx(options: {
  readonly root: string;
  readonly now?: number;
  readonly olderThanMs?: number;
  readonly sessionState: (ref: StorageSessionRef) => StorageSessionState;
}): { readonly ctx: StorageContext; readonly removedPaths: string[] } {
  const { fs: storageFs, removedPaths } = createTestFs(options.root);
  const controller = new AbortController();
  return {
    removedPaths,
    ctx: {
      now: options.now ?? NOW,
      olderThanMs: options.olderThanMs ?? 7 * DAY_MS,
      signal: controller.signal,
      fs: storageFs,
      sessionState: options.sessionState,
    },
  };
}

describe("runtime-pi StorageArea", () => {
  it("classifies referenced, unreferenced, unknown/corrupt, active, recent, forked-parent, unexpected types, and symlinks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-storage-"));
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-pi-outside-"),
    );
    try {
      const agentDir = path.join(tmpDir, "pi");
      const sessionsDir = path.join(agentDir, "sessions");
      const oldMtime = NOW - 20 * DAY_MS;
      const recentMtime = NOW - 2 * 60 * 60 * 1000; // 2 hours ago

      // Protected files in agentDir outside sessions/
      fs.mkdirSync(agentDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "auth.json"), '{"token":"secret"}');
      fs.writeFileSync(path.join(agentDir, "models.json"), "{}");
      fs.writeFileSync(path.join(agentDir, "settings.json"), "{}");

      // Outside target for symlinks
      const outsideFile = path.join(outsideDir, "precious.jsonl");
      writeSessionFile(
        outsideFile,
        `${makeSessionLine("outside_sess")}\n`,
        oldMtime,
      );
      const outsideSubdir = path.join(outsideDir, "precious-dir");
      writeSessionFile(
        path.join(outsideSubdir, "nested.jsonl"),
        `${makeSessionLine("outside_nested")}\n`,
        oldMtime,
      );

      // 1. Referenced session
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_ref.jsonl"),
        `${makeSessionLine("sess_ref")}\n`,
        oldMtime,
      );
      // 2. Unreferenced old session (candidate for deletion)
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_unref.jsonl"),
        `${makeSessionLine("sess_unref")}\n`,
        oldMtime,
      );
      // 3. Active in-process session (even though unreferenced & old)
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_active.jsonl"),
        `${makeSessionLine("sess_active")}\n`,
        oldMtime,
      );
      // 4. Recent unreferenced session (< 1 day old)
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_recent.jsonl"),
        `${makeSessionLine("sess_recent")}\n`,
        recentMtime,
      );
      // 5. Forked chain: child (referenced) -> parent (unreferenced) -> grandparent (unreferenced)
      const grandParentPath = path.join(sessionsDir, "2026-01-01_grandparent.jsonl");
      const parentPath = path.join(sessionsDir, "2026-01-01_parent.jsonl");
      const forkedChildPath = path.join(sessionsDir, "2026-01-01_forked_child.jsonl");
      writeSessionFile(
        grandParentPath,
        `${makeSessionLine("sess_grandparent")}\n`,
        oldMtime,
      );
      writeSessionFile(
        parentPath,
        `${makeSessionLine("sess_parent", { parentSession: grandParentPath })}\n`,
        oldMtime,
      );
      writeSessionFile(
        forkedChildPath,
        `${makeSessionLine("sess_forked_child", { parentSession: parentPath })}\n`,
        oldMtime,
      );
      // 6. Corrupt / unreadable header / empty / non-session JSONL
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_corrupt.jsonl"),
        "{not valid json\nstill broken\n",
        oldMtime,
      );
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_empty.jsonl"),
        "",
        oldMtime,
      );
      writeSessionFile(
        path.join(sessionsDir, "2026-01-01_wrong_header.jsonl"),
        '{"type":"message","id":"m1"}\n',
        oldMtime,
      );
      // 7. Unexpected file type
      writeSessionFile(
        path.join(sessionsDir, "notes.txt"),
        "keep me",
        oldMtime,
      );
      // 8. Symlinks pointing outside (file + directory)
      fs.symlinkSync(outsideFile, path.join(sessionsDir, "link_file.jsonl"));
      fs.symlinkSync(outsideSubdir, path.join(sessionsDir, "link_dir"));

      const cleared: string[] = [];
      const area = createPiStorageArea({
        agentDir,
        isActiveSession: (id) => id === "sess_active",
        clearSessionFileCache: (id) => cleared.push(id),
      });

      expect(area.id).toBe(PI_STORAGE_AREA_ID);
      expect(area.roots).toEqual([path.resolve(sessionsDir)]);
      const cat = area.categories.find(
        (c) => c.id === PI_ORPHAN_SESSIONS_CATEGORY_ID,
      )!;
      expect(cat.content).toBe(true);
      expect(cat.ageApplies).toBe(true);
      expect(cat.minAgeMs).toBe(PI_MIN_SESSION_FILE_AGE_MS);

      const referencedIds = new Set(["sess_ref", "sess_forked_child"]);
      const { ctx } = makeCtx({
        root: sessionsDir,
        olderThanMs: 0, // Still must keep <1d recent file!
        sessionState: (ref) =>
          referencedIds.has(ref.runtimeSessionId)
            ? "referenced"
            : "unreferenced",
      });

      const scanned = await cat.scan(ctx);
      expect(scanned.items.map((i) => i.id)).toEqual(["2026-01-01_unref.jsonl"]);

      const keptReasons = new Map(scanned.kept.map((k) => [k.id, k.reason]));
      expect(keptReasons.get("2026-01-01_ref.jsonl")).toBe("has_session");
      expect(keptReasons.get("2026-01-01_forked_child.jsonl")).toBe("has_session");
      expect(keptReasons.get("2026-01-01_parent.jsonl")).toBe("in_use");
      expect(keptReasons.get("2026-01-01_grandparent.jsonl")).toBe("in_use");
      expect(keptReasons.get("2026-01-01_active.jsonl")).toBe("in_use");
      expect(keptReasons.get("2026-01-01_recent.jsonl")).toBe("too_recent");
      expect(keptReasons.get("2026-01-01_corrupt.jsonl")).toBe("unknown");
      expect(keptReasons.get("2026-01-01_empty.jsonl")).toBe("unknown");
      expect(keptReasons.get("2026-01-01_wrong_header.jsonl")).toBe("unknown");
      expect(keptReasons.get("notes.txt")).toBe("unknown");
      expect(keptReasons.get("link_file.jsonl")).toBe("symlink");
      expect(keptReasons.get("link_dir")).toBe("symlink");

      // S3: when sessionState returns 'unknown', even the unreferenced file is kept as 'unknown'
      const unknownCtx = makeCtx({
        root: sessionsDir,
        olderThanMs: 0,
        sessionState: () => "unknown",
      }).ctx;
      const unknownScan = await cat.scan(unknownCtx);
      expect(unknownScan.items).toEqual([]);
      expect(
        unknownScan.kept.find((k) => k.id === "2026-01-01_unref.jsonl")?.reason,
      ).toBe("unknown");

      // Remove valid unreferenced file
      const rmRes = await cat.remove("2026-01-01_unref.jsonl", ctx);
      expect(rmRes.status).toBe("removed");
      expect(cleared).toContain("sess_unref");
      expect(
        fs.existsSync(path.join(sessionsDir, "2026-01-01_unref.jsonl")),
      ).toBe(false);

      // Direct remove() and releaseSession() must also refuse forked-parent, active, corrupt, and recent files
      expect(await cat.remove("2026-01-01_parent.jsonl", ctx)).toMatchObject({
        status: "skipped",
        reason: "in_use",
      });
      expect(
        await cat.remove("2026-01-01_grandparent.jsonl", ctx),
      ).toMatchObject({
        status: "skipped",
        reason: "in_use",
      });
      expect(
        await area.releaseSession!(
          { runtimeId: "pi", runtimeSessionId: "sess_grandparent" },
          ctx,
        ),
      ).toMatchObject({
        status: "skipped",
        reason: "in_use",
      });
      expect(
        await area.releaseSession!(
          { runtimeId: "pi", runtimeSessionId: "sess_active" },
          ctx,
        ),
      ).toMatchObject({
        status: "skipped",
        reason: "in_use",
      });
      expect(await cat.remove("2026-01-01_corrupt.jsonl", ctx)).toMatchObject({
        status: "skipped",
        reason: "unknown",
      });
      expect(await cat.remove("2026-01-01_recent.jsonl", ctx)).toMatchObject({
        status: "skipped",
        reason: "too_recent",
      });
      expect(await cat.remove("notes.txt", ctx)).toMatchObject({
        status: "skipped",
        reason: "unknown",
      });
      expect(fs.existsSync(parentPath)).toBe(true);
      expect(fs.existsSync(grandParentPath)).toBe(true);

      // Symlink targets outside were never touched
      expect(fs.existsSync(outsideFile)).toBe(true);
      expect(fs.existsSync(path.join(outsideSubdir, "nested.jsonl"))).toBe(true);
      // auth.json, models.json, settings.json untouched
      expect(fs.existsSync(path.join(agentDir, "auth.json"))).toBe(true);
      expect(fs.existsSync(path.join(agentDir, "models.json"))).toBe(true);
      expect(fs.existsSync(path.join(agentDir, "settings.json"))).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("defends remove() against path traversal, symlinks, vanished files, and TOCTOU re-referencing", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-toctou-"));
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-pi-toctou-out-"),
    );
    try {
      const agentDir = path.join(tmpDir, "pi");
      const sessionsDir = path.join(agentDir, "sessions");
      const oldMtime = NOW - 20 * DAY_MS;

      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.writeFileSync(path.join(agentDir, "auth.json"), '{"keep":true}');
      const outsideFile = path.join(outsideDir, "outside.jsonl");
      writeSessionFile(outsideFile, `${makeSessionLine("ext")}\n`, oldMtime);
      fs.symlinkSync(outsideFile, path.join(sessionsDir, "escape.jsonl"));

      const toctouFile = path.join(sessionsDir, "2026-01-01_race.jsonl");
      writeSessionFile(toctouFile, `${makeSessionLine("sess_race")}\n`, oldMtime);

      const vanishedFile = path.join(sessionsDir, "2026-01-01_vanish.jsonl");
      writeSessionFile(
        vanishedFile,
        `${makeSessionLine("sess_vanish")}\n`,
        oldMtime,
      );

      const area = createPiStorageArea({ agentDir });
      const cat = area.categories[0]!;

      let isRaceReferenced = false;
      const { ctx } = makeCtx({
        root: sessionsDir,
        olderThanMs: 7 * DAY_MS,
        sessionState: (ref) => {
          if (ref.runtimeSessionId === "sess_race" && isRaceReferenced) {
            return "referenced";
          }
          return "unreferenced";
        },
      });

      const scan = await cat.scan(ctx);
      expect(scan.items.map((i) => i.id).sort()).toEqual([
        "2026-01-01_race.jsonl",
        "2026-01-01_vanish.jsonl",
      ]);

      // 1. Path traversal attempts
      for (const badId of [
        "../auth.json",
        "../../outside.jsonl",
        "/etc/passwd",
        "sub/../../auth.json",
        "bad\0name.jsonl",
        "",
      ]) {
        const res = await cat.remove(badId, ctx);
        expect(res.status).toBe("skipped");
        if (res.status === "skipped") {
          expect(res.reason).toBe("outside_root");
        }
      }
      expect(fs.existsSync(path.join(agentDir, "auth.json"))).toBe(true);

      // 2. Symlink pointing outside
      const symRes = await cat.remove("escape.jsonl", ctx);
      expect(symRes).toMatchObject({ status: "skipped", reason: "symlink" });
      expect(fs.existsSync(outsideFile)).toBe(true);

      // 3. Vanished between scan and remove
      fs.unlinkSync(vanishedFile);
      const goneRes = await cat.remove("2026-01-01_vanish.jsonl", ctx);
      expect(goneRes).toMatchObject({
        status: "skipped",
        reason: "already_gone",
      });

      // 4. Becomes referenced between scan and remove
      isRaceReferenced = true;
      const raceRes = await cat.remove("2026-01-01_race.jsonl", ctx);
      expect(raceRes).toMatchObject({
        status: "skipped",
        reason: "has_session",
      });
      expect(fs.existsSync(toctouFile)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("refuses to follow a symlinked sessions directory in usage, scan, remove, and releaseSession", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-symroot-"));
    const outsideDir = fs.mkdtempSync(
      path.join(os.tmpdir(), "mira-pi-symroot-out-"),
    );
    try {
      const agentDir = path.join(tmpDir, "pi");
      fs.mkdirSync(agentDir, { recursive: true });
      const outsideFile = path.join(outsideDir, "2026-01-01_out.jsonl");
      writeSessionFile(
        outsideFile,
        `${makeSessionLine("sess_out")}\n`,
        NOW - 30 * DAY_MS,
      );
      fs.symlinkSync(outsideDir, path.join(agentDir, "sessions"));

      const area = createPiStorageArea({ agentDir });
      const { ctx } = makeCtx({
        root: path.join(agentDir, "sessions"),
        olderThanMs: 0,
        sessionState: () => "unreferenced",
      });

      expect(await area.usage(ctx)).toEqual({ bytes: 0 });
      const scanned = await area.categories[0]!.scan(ctx);
      expect(scanned.items).toEqual([]);
      expect(scanned.kept[0]?.reason).toBe("symlink");
      expect(
        await area.categories[0]!.remove("2026-01-01_out.jsonl", ctx),
      ).toMatchObject({ status: "skipped", reason: "symlink" });
      expect(
        await area.releaseSession!(
          { runtimeId: "pi", runtimeSessionId: "sess_out" },
          ctx,
        ),
      ).toMatchObject({ status: "skipped", reason: "symlink" });
      expect(fs.existsSync(outsideFile)).toBe(true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      fs.rmSync(outsideDir, { recursive: true, force: true });
    }
  });

  it("supports sessionBytes and releaseSession with full safety re-checks", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-release-"));
    try {
      const agentDir = path.join(tmpDir, "pi");
      const sessionsDir = path.join(agentDir, "sessions");
      const recentMtime = NOW - 60_000; // Brand new (1 min old)
      const content = `${makeSessionLine("sess_del")}\n{"type":"message","id":"m1","parentId":null,"timestamp":"2026-01-01T00:00:00Z","message":{"role":"user","content":"hi"}}\n`;
      const targetPath = path.join(sessionsDir, "2026-01-01_del.jsonl");
      writeSessionFile(targetPath, content, recentMtime);

      const cleared: string[] = [];
      let state: StorageSessionState = "referenced";
      const area = createPiStorageArea({
        agentDir,
        clearSessionFileCache: (id) => cleared.push(id),
      });
      const { ctx } = makeCtx({
        root: sessionsDir,
        sessionState: () => state,
      });

      const ref: StorageSessionRef = {
        runtimeId: "pi",
        runtimeSessionId: "sess_del",
      };
      expect(await area.sessionBytes!(ref, ctx)).toBe(Buffer.byteLength(content));
      expect(
        await area.sessionBytes!(
          { runtimeId: "dim", runtimeSessionId: "sess_del" },
          ctx,
        ),
      ).toBe(0);

      // Refuses while referenced
      expect(await area.releaseSession!(ref, ctx)).toMatchObject({
        status: "skipped",
        reason: "has_session",
      });
      expect(fs.existsSync(targetPath)).toBe(true);

      // Refuses when unknown
      state = "unknown";
      expect(await area.releaseSession!(ref, ctx)).toMatchObject({
        status: "skipped",
        reason: "unknown",
      });
      expect(fs.existsSync(targetPath)).toBe(true);

      // Succeeds when unreferenced (even though file is <1d old)
      state = "unreferenced";
      const released = await area.releaseSession!(ref, ctx);
      expect(released).toEqual({
        status: "removed",
        freedBytes: Buffer.byteLength(content),
      });
      expect(cleared).toContain("sess_del");
      expect(fs.existsSync(targetPath)).toBe(false);

      // Idempotent second call returns already_gone
      expect(await area.releaseSession!(ref, ctx)).toMatchObject({
        status: "skipped",
        reason: "already_gone",
      });
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("keeps a remaining real Pi session resumable after removing its unreferenced neighbor and protects active sessions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-pi-resume-"));
    interface PiInner {
      readonly session: {
        readonly sessionManager: {
          appendMessage(m: unknown): void;
          buildSessionContext(): {
            readonly messages: readonly { readonly role: string; readonly content: unknown }[];
          };
        };
      };
    }
    try {
      const agentDir = path.join(tmpDir, "pi");
      const sessionsDir = path.join(agentDir, "sessions");
      const projectCwd = path.join(tmpDir, "workspace");
      fs.mkdirSync(projectCwd, { recursive: true });

      const runtime = createPiRuntime({ agentDir });
      const keptSession = await runtime.createSession({
        cwd: projectCwd,
        tools: [],
        mcpServers: [],
        skills: [],
        contextFiles: [],
      });
      const keptId = keptSession.ref.sessionId;
      const keptInner = keptSession as unknown as PiInner;
      keptInner.session.sessionManager.appendMessage({
        role: "user",
        content: "preserve this prompt",
        timestamp: NOW - 30 * DAY_MS,
      });
      keptInner.session.sessionManager.appendMessage({
        role: "assistant",
        content: [{ type: "text", text: "preserve this reply" }],
        api: "x",
        provider: "x",
        model: "x",
        usage: {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: NOW - 30 * DAY_MS,
      });

      const filesAfterCreate = fs
        .readdirSync(sessionsDir)
        .filter((f) => f.endsWith(".jsonl"));
      expect(filesAfterCreate.length).toBe(1);
      const keptFile = path.join(sessionsDir, filesAfterCreate[0]!);
      const keptHeader = await readPiSessionHeader(keptFile);
      expect(keptHeader?.id).toBe(keptId);

      // Backdate kept file while the session is still active in-process -> must be kept as `in_use`
      const oldMtime = NOW - 30 * DAY_MS;
      fs.utimesSync(keptFile, oldMtime / 1000, oldMtime / 1000);
      const area = runtime.storageArea();
      const cat = area.categories[0]!;
      const unrefCtx = makeCtx({
        root: sessionsDir,
        olderThanMs: 7 * DAY_MS,
        sessionState: () => "unreferenced",
      }).ctx;
      const activeScan = await cat.scan(unrefCtx);
      expect(activeScan.items).toEqual([]);
      expect(
        activeScan.kept.find((k) => k.id === path.basename(keptFile))?.reason,
      ).toBe("in_use");

      // Create a second real session, flush it, and dispose both so neither is active.
      const neighborSession = await runtime.createSession({
        cwd: projectCwd,
        tools: [],
        mcpServers: [],
        skills: [],
        contextFiles: [],
      });
      const neighborId = neighborSession.ref.sessionId;
      (neighborSession as unknown as PiInner).session.sessionManager.appendMessage({
        role: "user",
        content: "orphan prompt",
        timestamp: oldMtime,
      });
      await neighborSession.dispose();
      await keptSession.dispose();

      const allFiles = fs
        .readdirSync(sessionsDir)
        .filter((f) => f.endsWith(".jsonl"));
      expect(allFiles.length).toBe(2);
      const neighborFileName = allFiles.find((f) => f !== path.basename(keptFile))!;
      const neighborFile = path.join(sessionsDir, neighborFileName);
      fs.utimesSync(neighborFile, oldMtime / 1000, oldMtime / 1000);

      const { ctx } = makeCtx({
        root: sessionsDir,
        olderThanMs: 7 * DAY_MS,
        sessionState: (ref) =>
          ref.runtimeSessionId === keptId ? "referenced" : "unreferenced",
      });

      const scan = await cat.scan(ctx);
      expect(scan.items.map((i) => i.id)).toEqual([neighborFileName]);
      expect(
        scan.kept.find((k) => k.id === path.basename(keptFile))?.reason,
      ).toBe("has_session");

      const removed = await cat.remove(neighborFileName, ctx);
      expect(removed.status).toBe("removed");
      expect(fs.existsSync(neighborFile)).toBe(false);
      expect(fs.existsSync(keptFile)).toBe(true);

      // Verify removed session cannot be resumed from stale sessionFileById cache
      await expect(
        runtime.resumeSession(
          { runtimeId: "pi", sessionId: neighborId, cwd: projectCwd },
          { cwd: projectCwd, tools: [], mcpServers: [], skills: [], contextFiles: [] },
        ),
      ).rejects.toThrow();

      // Prove the remaining Pi session still resumes cleanly on a fresh PiRuntime instance
      // with its conversation history intact.
      const freshRuntime = createPiRuntime({ agentDir });
      const resumed = await freshRuntime.resumeSession(
        { runtimeId: "pi", sessionId: keptId, cwd: projectCwd },
        {
          cwd: projectCwd,
          tools: [],
          mcpServers: [],
          skills: [],
          contextFiles: [],
        },
      );
      expect(resumed.ref.sessionId).toBe(keptId);
      const messages = (
        resumed as unknown as PiInner
      ).session.sessionManager.buildSessionContext().messages;
      expect(messages.map((m) => m.role)).toEqual(["user", "assistant"]);
      await resumed.dispose();
      await freshRuntime.dispose();
      await runtime.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
