import * as fs from "node:fs";
import * as path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  StorageArea,
  StorageCategory,
  StorageContext,
  StorageItem,
  StorageKeepReason,
  StorageKeptItem,
  StorageRemoveResult,
  StorageRemoveSkipped,
  StorageSessionRef,
} from "@mira/storage-api";

export const PI_STORAGE_AREA_ID = "runtime-pi";
export const PI_ORPHAN_SESSIONS_CATEGORY_ID = "runtime-pi.orphan-sessions";
export const PI_MIN_SESSION_FILE_AGE_MS = 24 * 60 * 60 * 1000;

/** Matches `@earendil-works/pi-coding-agent` `SessionManager` bounded header scan limit. */
const MAX_SESSION_HEADER_SCAN_BYTES = 1024 * 1024;
const SESSION_HEADER_READ_BUFFER_SIZE = 4096;

export interface PiSessionHeaderInfo {
  readonly id: string;
  readonly parentSession?: string;
}

export interface PiStorageAreaOptions {
  readonly runtimeId?: string;
  readonly agentDir: string;
  readonly isActiveSession?: (
    sessionId: string,
    fullPath: string,
    realPath: string,
  ) => boolean;
  readonly getCachedSessionFile?: (sessionId: string) => string | undefined;
  readonly clearSessionFileCache?: (
    sessionId: string,
    removedPath?: string,
  ) => void;
}

function parseSessionEntryLine(line: string): Record<string, unknown> | null {
  if (!line.trim()) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Matches `SessionManager`'s `parseSessionHeaderCandidate`:
 * blank and malformed lines before the header are skipped; the first parseable
 * JSON object must be a valid `type === "session"` header with a non-empty string `id`.
 * Returns `undefined` to keep scanning, `null` when a non-header object was seen,
 * or the extracted header info.
 */
function parseSessionHeaderCandidate(
  line: string,
): PiSessionHeaderInfo | null | undefined {
  if (!line.trim()) {
    return undefined;
  }
  const entry = parseSessionEntryLine(line);
  if (!entry) {
    return undefined;
  }
  if (entry.type !== "session" || typeof entry.id !== "string") {
    return null;
  }
  const id = entry.id.trim();
  if (!id) {
    return null;
  }
  const parentSession =
    typeof entry.parentSession === "string" && entry.parentSession.trim().length > 0
      ? entry.parentSession.trim()
      : undefined;
  return {
    id,
    ...(parentSession !== undefined ? { parentSession } : {}),
  };
}

/**
 * Reads a PI JSONL session file header using the same bounded-scan semantics as
 * `@earendil-works/pi-coding-agent` `SessionManager`, without following symlinks.
 */
export async function readPiSessionHeader(
  filePath: string,
): Promise<PiSessionHeaderInfo | null> {
  const openFlags =
    fs.constants.O_RDONLY |
    (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0);
  let handle: fs.promises.FileHandle | undefined;
  try {
    handle = await fs.promises.open(filePath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile()) {
      return null;
    }

    const decoder = new StringDecoder("utf8");
    const buffer = Buffer.allocUnsafe(SESSION_HEADER_READ_BUFFER_SIZE);
    const lineChunks: string[] = [];
    let scannedBytes = 0;

    while (scannedBytes < MAX_SESSION_HEADER_SCAN_BYTES) {
      const readLength = Math.min(
        buffer.length,
        MAX_SESSION_HEADER_SCAN_BYTES - scannedBytes,
      );
      const { bytesRead } = await handle.read(buffer, 0, readLength, null);
      if (bytesRead === 0) {
        lineChunks.push(decoder.end());
        return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
      }
      scannedBytes += bytesRead;
      const chunk = decoder.write(buffer.subarray(0, bytesRead));
      let lineStart = 0;
      let newlineIndex = chunk.indexOf("\n", lineStart);
      while (newlineIndex !== -1) {
        lineChunks.push(chunk.slice(lineStart, newlineIndex));
        const header = parseSessionHeaderCandidate(lineChunks.join(""));
        if (header !== undefined) {
          return header;
        }
        lineChunks.length = 0;
        lineStart = newlineIndex + 1;
        newlineIndex = chunk.indexOf("\n", lineStart);
      }
      lineChunks.push(chunk.slice(lineStart));
    }

    // Match SDK EOF probe right at MAX_SESSION_HEADER_SCAN_BYTES.
    const probe = Buffer.allocUnsafe(1);
    const { bytesRead } = await handle.read(probe, 0, 1, null);
    if (bytesRead === 0) {
      lineChunks.push(decoder.end());
      return parseSessionHeaderCandidate(lineChunks.join("")) ?? null;
    }
    return null;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

function normalizeMatchPath(filePath: string): string {
  const resolved = path.resolve(filePath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return (
    rel.length > 0 &&
    rel !== "." &&
    !rel.startsWith("..") &&
    !path.isAbsolute(rel)
  );
}

type PathCheckResult =
  | {
      readonly ok: true;
      readonly itemId: string;
      readonly fullPath: string;
      readonly realPath: string;
      readonly stat: fs.Stats;
    }
  | {
      readonly ok: false;
      readonly reason: StorageKeepReason;
      readonly detail?: string;
    };

async function validateAndResolveSessionItemPath(
  sessionsDir: string,
  itemId: string,
): Promise<PathCheckResult> {
  if (
    typeof itemId !== "string" ||
    itemId.length === 0 ||
    itemId.includes("\0") ||
    itemId.startsWith("/") ||
    itemId.startsWith("\\") ||
    /^[A-Za-z]:/.test(itemId) ||
    path.isAbsolute(itemId)
  ) {
    return {
      ok: false,
      reason: "outside_root",
      detail: "Invalid session item identifier",
    };
  }

  const segments = itemId.split(/[/\\]/);
  for (const seg of segments) {
    if (!seg || seg === "." || seg === "..") {
      return {
        ok: false,
        reason: "outside_root",
        detail: "Path traversal is not allowed in item identifier",
      };
    }
  }

  const resolvedSessionsDir = path.resolve(sessionsDir);
  const resolvedTarget = path.resolve(resolvedSessionsDir, ...segments);
  if (!isStrictlyInside(resolvedSessionsDir, resolvedTarget)) {
    return {
      ok: false,
      reason: "outside_root",
      detail: "Item resolves outside the PI sessions directory",
    };
  }

  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(resolvedSessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: false, reason: "already_gone" };
    }
    return { ok: false, reason: "unknown", detail: "Cannot inspect sessions directory" };
  }
  if (rootStat.isSymbolicLink()) {
    return {
      ok: false,
      reason: "symlink",
      detail: "Sessions directory is a symbolic link",
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      reason: "unknown",
      detail: "Sessions root is not a directory",
    };
  }

  // Walk each intermediate directory segment without following symlinks.
  let current = resolvedSessionsDir;
  for (let i = 0; i < segments.length - 1; i++) {
    current = path.join(current, segments[i]!);
    let segStat: fs.Stats;
    try {
      segStat = await fs.promises.lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { ok: false, reason: "already_gone" };
      }
      return { ok: false, reason: "unknown", detail: "Cannot inspect parent directory" };
    }
    if (segStat.isSymbolicLink()) {
      return {
        ok: false,
        reason: "symlink",
        detail: "Parent path contains a symbolic link",
      };
    }
    if (!segStat.isDirectory()) {
      return {
        ok: false,
        reason: "unknown",
        detail: "Parent path is not a directory",
      };
    }
  }

  let targetStat: fs.Stats;
  try {
    targetStat = await fs.promises.lstat(resolvedTarget);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { ok: false, reason: "already_gone" };
    }
    return { ok: false, reason: "unknown", detail: "Cannot inspect target file" };
  }

  if (targetStat.isSymbolicLink()) {
    return {
      ok: false,
      reason: "symlink",
      detail: "Symbolic link is never followed or removed",
    };
  }
  if (!targetStat.isFile()) {
    return {
      ok: false,
      reason: "unknown",
      detail: "Target is not a regular file",
    };
  }

  const fileName = segments[segments.length - 1]!;
  if (!fileName.endsWith(".jsonl")) {
    return {
      ok: false,
      reason: "unknown",
      detail: "Unexpected file type (expected .jsonl)",
    };
  }

  let realSessionsDir: string;
  let realParentDir: string;
  try {
    realSessionsDir = await fs.promises.realpath(resolvedSessionsDir);
    realParentDir = await fs.promises.realpath(path.dirname(resolvedTarget));
  } catch {
    return { ok: false, reason: "unknown", detail: "Cannot resolve real parent path" };
  }
  const realTarget = path.join(realParentDir, fileName);
  if (!isStrictlyInside(realSessionsDir, realTarget)) {
    return {
      ok: false,
      reason: "outside_root",
      detail: "Resolved target escapes the PI sessions directory",
    };
  }

  return {
    ok: true,
    itemId: segments.join("/"),
    fullPath: resolvedTarget,
    realPath: realTarget,
    stat: targetStat,
  };
}

interface ScannedOtherEntry {
  readonly kind: "symlink" | "non_file" | "unexpected_ext";
  readonly itemId: string;
  readonly fullPath: string;
  readonly size: number;
  readonly mtimeMs: number;
}

interface ScannedJsonlEntry {
  readonly kind: "jsonl";
  readonly itemId: string;
  readonly fullPath: string;
  readonly realPath: string;
  readonly size: number;
  readonly mtimeMs: number;
  readonly header: PiSessionHeaderInfo | null;
}

type ScannedEntry = ScannedOtherEntry | ScannedJsonlEntry;

interface ScanCollection {
  readonly rootStatus: "ok" | "missing" | "symlink" | "not_dir";
  readonly realSessionsDir?: string;
  readonly entries: readonly ScannedEntry[];
}

async function collectSessionEntries(
  sessionsDir: string,
  signal?: AbortSignal,
): Promise<ScanCollection> {
  signal?.throwIfAborted();
  const resolvedSessionsDir = path.resolve(sessionsDir);
  let rootStat: fs.Stats;
  try {
    rootStat = await fs.promises.lstat(resolvedSessionsDir);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
      return { rootStatus: "missing", entries: [] };
    }
    return { rootStatus: "not_dir", entries: [] };
  }
  if (rootStat.isSymbolicLink()) {
    return { rootStatus: "symlink", entries: [] };
  }
  if (!rootStat.isDirectory()) {
    return { rootStatus: "not_dir", entries: [] };
  }

  const realSessionsDir = await fs.promises.realpath(resolvedSessionsDir);
  const entries: ScannedEntry[] = [];

  const walk = async (
    currentDir: string,
    currentRealDir: string,
    relPrefix: string,
  ): Promise<void> => {
    signal?.throwIfAborted();
    let dirEntries: fs.Dirent[];
    try {
      dirEntries = await fs.promises.readdir(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const dirent of dirEntries) {
      signal?.throwIfAborted();
      const fullPath = path.join(currentDir, dirent.name);
      const itemId = relPrefix ? `${relPrefix}/${dirent.name}` : dirent.name;
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(fullPath);
      } catch {
        continue;
      }

      if (st.isSymbolicLink()) {
        entries.push({
          kind: "symlink",
          itemId,
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
        continue;
      }
      if (st.isDirectory()) {
        await walk(fullPath, path.join(currentRealDir, dirent.name), itemId);
        continue;
      }
      if (!st.isFile()) {
        entries.push({
          kind: "non_file",
          itemId,
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
        continue;
      }
      if (!dirent.name.endsWith(".jsonl")) {
        entries.push({
          kind: "unexpected_ext",
          itemId,
          fullPath,
          size: st.size,
          mtimeMs: st.mtimeMs,
        });
        continue;
      }

      const header = await readPiSessionHeader(fullPath);
      entries.push({
        kind: "jsonl",
        itemId,
        fullPath,
        realPath: path.join(currentRealDir, dirent.name),
        size: st.size,
        mtimeMs: st.mtimeMs,
        header,
      });
    }
  };

  await walk(resolvedSessionsDir, realSessionsDir, "");
  return { rootStatus: "ok", realSessionsDir, entries };
}

/**
 * Resolves the realpath of a parent reference only when the target exists and
 * resides strictly inside `realSessionsDir`, without following a symlink target.
 */
async function resolveParentRefKeys(
  parentRef: string,
  realSessionsDir: string,
): Promise<readonly string[]> {
  const keys = new Set<string>();
  keys.add(parentRef);
  keys.add(normalizeMatchPath(parentRef));
  try {
    const resolved = path.resolve(parentRef);
    const parentStat = await fs.promises.lstat(resolved);
    if (!parentStat.isSymbolicLink() && parentStat.isFile()) {
      const realParentDir = await fs.promises.realpath(path.dirname(resolved));
      const realCandidate = path.join(realParentDir, path.basename(resolved));
      if (isStrictlyInside(realSessionsDir, realCandidate)) {
        keys.add(normalizeMatchPath(realCandidate));
      }
    }
  } catch {
    // Ignore missing or unreadable parent paths; string/normalized keys still participate.
  }
  return [...keys];
}

function candidateLookupKeys(entry: ScannedJsonlEntry): readonly string[] {
  const keys = [
    entry.itemId,
    normalizeMatchPath(entry.fullPath),
    normalizeMatchPath(entry.realPath),
  ];
  if (entry.header?.id) {
    keys.push(entry.header.id);
  }
  return keys;
}

interface ClassifiedScan {
  readonly items: readonly StorageItem[];
  readonly kept: readonly StorageKeptItem[];
  readonly keptById: ReadonlyMap<string, StorageKeptItem>;
  readonly candidateById: ReadonlyMap<string, ScannedJsonlEntry>;
}

async function classifySessionEntries(
  collection: ScanCollection,
  ctx: StorageContext,
  options: {
    readonly runtimeId: string;
    readonly isActiveSession?: PiStorageAreaOptions["isActiveSession"];
  },
): Promise<ClassifiedScan> {
  if (collection.rootStatus === "symlink") {
    const keptItem: StorageKeptItem = {
      id: ".",
      label: "sessions",
      bytes: null,
      reason: "symlink",
      detail: "Sessions directory is a symbolic link",
    };
    return {
      items: [],
      kept: [keptItem],
      keptById: new Map([[keptItem.id, keptItem]]),
      candidateById: new Map(),
    };
  }
  if (collection.rootStatus !== "ok" || !collection.realSessionsDir) {
    return {
      items: [],
      kept: [],
      keptById: new Map(),
      candidateById: new Map(),
    };
  }

  const effectiveMinAgeMs = Math.max(
    PI_MIN_SESSION_FILE_AGE_MS,
    Math.max(0, ctx.olderThanMs),
  );

  const keptList: StorageKeptItem[] = [];
  const keptById = new Map<string, StorageKeptItem>();
  const keptJsonlEntries: ScannedJsonlEntry[] = [];
  const candidateById = new Map<string, ScannedJsonlEntry>();

  const recordKept = (
    entry: ScannedEntry,
    reason: StorageKeepReason,
    detail?: string,
  ): void => {
    const item: StorageKeptItem = {
      id: entry.itemId,
      label: entry.itemId,
      bytes: entry.size,
      lastUsedAt: Math.floor(entry.mtimeMs),
      reason,
      ...(detail ? { detail } : {}),
    };
    keptList.push(item);
    keptById.set(entry.itemId, item);
    if (entry.kind === "jsonl") {
      keptJsonlEntries.push(entry);
    }
  };

  for (const entry of collection.entries) {
    ctx.signal.throwIfAborted();
    if (entry.kind !== "jsonl") {
      if (entry.kind === "symlink") {
        recordKept(
          entry,
          "symlink",
          "Symbolic link is never followed or removed",
        );
      } else if (entry.kind === "non_file") {
        recordKept(entry, "unknown", "Not a regular file");
      } else {
        recordKept(entry, "unknown", "Unexpected file type (expected .jsonl)");
      }
      continue;
    }
    if (!entry.header) {
      recordKept(entry, "unknown", "Could not read PI session header");
      continue;
    }

    if (
      options.isActiveSession?.(
        entry.header.id,
        entry.fullPath,
        entry.realPath,
      )
    ) {
      recordKept(entry, "in_use", "Session is active in memory");
      continue;
    }

    const state = ctx.sessionState({
      runtimeId: options.runtimeId,
      runtimeSessionId: entry.header.id,
    });
    if (state === "referenced") {
      recordKept(entry, "has_session");
      continue;
    }
    if (state !== "unreferenced") {
      recordKept(entry, "unknown", "Session reference state is unknown");
      continue;
    }

    if (ctx.now - entry.mtimeMs < effectiveMinAgeMs) {
      recordKept(entry, "too_recent");
      continue;
    }

    candidateById.set(entry.itemId, entry);
  }

  // Transitive parent protection: keep any candidate referenced via `parentSession`
  // by a kept session file (including chains of forked sessions).
  if (candidateById.size > 0 && keptJsonlEntries.length > 0) {
    const candidatesByKey = new Map<string, ScannedJsonlEntry[]>();
    for (const candidate of candidateById.values()) {
      for (const key of candidateLookupKeys(candidate)) {
        const list = candidatesByKey.get(key);
        if (list) {
          list.push(candidate);
        } else {
          candidatesByKey.set(key, [candidate]);
        }
      }
    }

    const worklist: string[] = [];
    const seenRefs = new Set<string>();
    const enqueueParentRef = (ref: string | undefined): void => {
      if (!ref || seenRefs.has(ref)) {
        return;
      }
      seenRefs.add(ref);
      worklist.push(ref);
    };

    for (const keptEntry of keptJsonlEntries) {
      enqueueParentRef(keptEntry.header?.parentSession);
    }

    while (worklist.length > 0) {
      ctx.signal.throwIfAborted();
      const parentRef = worklist.pop()!;
      const refKeys = await resolveParentRefKeys(
        parentRef,
        collection.realSessionsDir,
      );
      for (const key of refKeys) {
        const matches = candidatesByKey.get(key);
        if (!matches) continue;
        for (const match of matches) {
          if (!candidateById.has(match.itemId)) continue;
          candidateById.delete(match.itemId);
          recordKept(
            match,
            "in_use",
            "Referenced as parent by a kept session file",
          );
          enqueueParentRef(match.header?.parentSession);
        }
      }
    }
  }

  const items: StorageItem[] = [...candidateById.values()].map((entry) => ({
    id: entry.itemId,
    label: entry.itemId,
    bytes: entry.size,
    lastUsedAt: Math.floor(entry.mtimeMs),
  }));

  return {
    items,
    kept: keptList,
    keptById,
    candidateById,
  };
}

export function createPiStorageArea(options: PiStorageAreaOptions): StorageArea {
  const runtimeId = options.runtimeId ?? "pi";
  const sessionsDir = path.resolve(path.join(options.agentDir, "sessions"));

  const category: StorageCategory = {
    id: PI_ORPHAN_SESSIONS_CATEGORY_ID,
    label: {
      en: "Runtime session files without a session",
      zh: "无关联会话的运行时会话文件",
    },
    description: {
      en: "PI runtime session files on disk that are no longer linked to any Mira session. Permanent deletion.",
      zh: "磁盘上不再关联任何 Mira 会话的 PI 运行时会话文件。删除后不可恢复。",
    },
    content: true,
    ageApplies: true,
    minAgeMs: PI_MIN_SESSION_FILE_AGE_MS,

    async scan(ctx: StorageContext) {
      const collection = await collectSessionEntries(sessionsDir, ctx.signal);
      const classified = await classifySessionEntries(collection, ctx, {
        runtimeId,
        isActiveSession: options.isActiveSession,
      });
      return {
        items: classified.items,
        kept: classified.kept,
      };
    },

    async remove(
      itemId: string,
      ctx: StorageContext,
    ): Promise<StorageRemoveResult> {
      const checked = await validateAndResolveSessionItemPath(sessionsDir, itemId);
      if (!checked.ok) {
        return {
          status: "skipped",
          reason: checked.reason,
          ...(checked.detail ? { detail: checked.detail } : {}),
        };
      }

      const header = await readPiSessionHeader(checked.fullPath);
      if (!header) {
        return {
          status: "skipped",
          reason: "unknown",
          detail: "Could not read PI session header",
        };
      }

      const effectiveMinAgeMs = Math.max(
        PI_MIN_SESSION_FILE_AGE_MS,
        Math.max(0, ctx.olderThanMs),
      );
      if (ctx.now - checked.stat.mtimeMs < effectiveMinAgeMs) {
        return { status: "skipped", reason: "too_recent" };
      }

      // Full re-check across the sessions directory (including parent references from kept files).
      const collection = await collectSessionEntries(sessionsDir, ctx.signal);
      const classified = await classifySessionEntries(collection, ctx, {
        runtimeId,
        isActiveSession: options.isActiveSession,
      });
      const keptEntry = classified.keptById.get(checked.itemId);
      if (keptEntry) {
        return {
          status: "skipped",
          reason: keptEntry.reason,
          ...(keptEntry.detail ? { detail: keptEntry.detail } : {}),
        };
      }
      const classifiedEntry = classified.candidateById.get(checked.itemId);
      if (!classifiedEntry) {
        return { status: "skipped", reason: "already_gone" };
      }
      if (classifiedEntry.header?.id !== header.id) {
        return {
          status: "skipped",
          reason: "changed",
          detail: "Session header changed during classification",
        };
      }

      const recheckBeforeRemove = (): StorageRemoveSkipped | undefined => {
        if (
          options.isActiveSession?.(
            header.id,
            checked.fullPath,
            checked.realPath,
          )
        ) {
          return {
            status: "skipped",
            reason: "in_use",
            detail: "Session is active in memory",
          };
        }
        const state = ctx.sessionState({
          runtimeId,
          runtimeSessionId: header.id,
        });
        if (state === "referenced") {
          return { status: "skipped", reason: "has_session" };
        }
        if (state !== "unreferenced") {
          return {
            status: "skipped",
            reason: "unknown",
            detail: "Session reference state is unknown",
          };
        }
        let st: fs.Stats;
        try {
          st = fs.lstatSync(checked.realPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
            return { status: "skipped", reason: "already_gone" };
          }
          return {
            status: "skipped",
            reason: "unknown",
            detail: "Cannot verify session file before removal",
          };
        }
        if (st.isSymbolicLink()) {
          return {
            status: "skipped",
            reason: "symlink",
            detail: "Symbolic link is never followed or removed",
          };
        }
        if (!st.isFile()) {
          return {
            status: "skipped",
            reason: "changed",
            detail: "Session file type changed before removal",
          };
        }
        if (
          st.mtimeMs !== classifiedEntry.mtimeMs ||
          st.size !== classifiedEntry.size
        ) {
          return {
            status: "skipped",
            reason: "changed",
            detail: "Session file changed after classification",
          };
        }
        return undefined;
      };

      // Pre-check before entering StorageFs.remove, and pass the same synchronous
      // recheck to execute right before rm with zero awaits in between (S2).
      const preSkip = recheckBeforeRemove();
      if (preSkip) {
        return preSkip;
      }

      const result = await ctx.fs.remove(checked.fullPath, {
        recheck: recheckBeforeRemove,
      });
      if (result.status === "removed") {
        options.clearSessionFileCache?.(header.id, checked.fullPath);
      }
      return result;
    },
  };

  return {
    id: PI_STORAGE_AREA_ID,
    label: {
      en: "PI runtime",
      zh: "PI 运行时",
    },
    roots: [sessionsDir],
    categories: [category],

    async usage(ctx: StorageContext): Promise<{ readonly bytes: number }> {
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(sessionsDir);
      } catch {
        return { bytes: 0 };
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { bytes: 0 };
      }
      const bytes = await ctx.fs.size(sessionsDir, ctx.signal);
      return { bytes };
    },

    async sessionBytes(
      ref: StorageSessionRef,
      ctx: StorageContext,
    ): Promise<number> {
      if (ref.runtimeId !== runtimeId || !ref.runtimeSessionId) {
        return 0;
      }

      const cached = options.getCachedSessionFile?.(ref.runtimeSessionId);
      if (cached) {
        const rel = path.relative(sessionsDir, path.resolve(cached));
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          const checked = await validateAndResolveSessionItemPath(
            sessionsDir,
            rel.split(path.sep).join("/"),
          );
          if (checked.ok) {
            const header = await readPiSessionHeader(checked.fullPath);
            if (header?.id === ref.runtimeSessionId) {
              return checked.stat.size;
            }
          }
        }
      }

      const collection = await collectSessionEntries(sessionsDir, ctx.signal);
      if (collection.rootStatus !== "ok") {
        return 0;
      }
      let total = 0;
      for (const entry of collection.entries) {
        if (
          entry.kind === "jsonl" &&
          entry.header?.id === ref.runtimeSessionId
        ) {
          total += entry.size;
        }
      }
      return total;
    },

    async releaseSession(
      ref: StorageSessionRef,
      ctx: StorageContext,
    ): Promise<StorageRemoveResult> {
      if (ref.runtimeId !== runtimeId || !ref.runtimeSessionId) {
        return {
          status: "skipped",
          reason: "unknown",
          detail: "Session ref does not belong to PI runtime",
        };
      }

      const initialState = ctx.sessionState(ref);
      if (initialState === "referenced") {
        return { status: "skipped", reason: "has_session" };
      }
      if (initialState !== "unreferenced") {
        return {
          status: "skipped",
          reason: "unknown",
          detail: "Session reference state is unknown",
        };
      }

      const collection = await collectSessionEntries(sessionsDir, ctx.signal);
      if (collection.rootStatus === "symlink") {
        return {
          status: "skipped",
          reason: "symlink",
          detail: "Sessions directory is a symbolic link",
        };
      }
      if (collection.rootStatus !== "ok" || !collection.realSessionsDir) {
        options.clearSessionFileCache?.(ref.runtimeSessionId);
        return { status: "skipped", reason: "already_gone" };
      }

      const matches = collection.entries.filter(
        (entry): entry is ScannedJsonlEntry =>
          entry.kind === "jsonl" && entry.header?.id === ref.runtimeSessionId,
      );
      if (matches.length === 0) {
        options.clearSessionFileCache?.(ref.runtimeSessionId);
        return { status: "skipped", reason: "already_gone" };
      }

      // Check whether any OTHER kept session file refers to any matching file as its parent
      // (directly or transitively through a fork chain).
      const protectedParentKeys = new Set<string>();
      const otherEntries = collection.entries.filter(
        (entry): entry is ScannedJsonlEntry =>
          entry.kind === "jsonl" && entry.header?.id !== ref.runtimeSessionId,
      );
      const otherByKey = new Map<string, ScannedJsonlEntry[]>();
      for (const other of otherEntries) {
        for (const key of candidateLookupKeys(other)) {
          const list = otherByKey.get(key);
          if (list) {
            list.push(other);
          } else {
            otherByKey.set(key, [other]);
          }
        }
      }
      const worklist: string[] = [];
      const seenRefs = new Set<string>();
      const enqueueRef = (parentRef: string | undefined): void => {
        if (!parentRef || seenRefs.has(parentRef)) return;
        seenRefs.add(parentRef);
        worklist.push(parentRef);
      };
      for (const other of otherEntries) {
        const parentRef = other.header?.parentSession;
        if (!parentRef) continue;
        const otherActive = other.header
          ? Boolean(
              options.isActiveSession?.(
                other.header.id,
                other.fullPath,
                other.realPath,
              ),
            )
          : false;
        const otherState = other.header
          ? ctx.sessionState({
              runtimeId,
              runtimeSessionId: other.header.id,
            })
          : "unknown";
        if (otherActive || otherState !== "unreferenced") {
          enqueueRef(parentRef);
        }
      }
      while (worklist.length > 0) {
        ctx.signal.throwIfAborted();
        const parentRef = worklist.pop()!;
        const keys = await resolveParentRefKeys(
          parentRef,
          collection.realSessionsDir,
        );
        for (const key of keys) {
          protectedParentKeys.add(key);
          const intermediate = otherByKey.get(key);
          if (!intermediate) continue;
          for (const entry of intermediate) {
            enqueueRef(entry.header?.parentSession);
          }
        }
      }

      let freedBytes = 0;
      let removedAny = false;
      let lastSkip: StorageRemoveResult | undefined;

      for (const target of matches) {
        const keys = candidateLookupKeys(target);
        if (keys.some((k) => protectedParentKeys.has(k))) {
          lastSkip = {
            status: "skipped",
            reason: "in_use",
            detail: "Referenced as parent by a kept session file",
          };
          continue;
        }

        const checked = await validateAndResolveSessionItemPath(
          sessionsDir,
          target.itemId,
        );
        if (!checked.ok) {
          lastSkip = {
            status: "skipped",
            reason: checked.reason,
            ...(checked.detail ? { detail: checked.detail } : {}),
          };
          continue;
        }

        const recheckReleaseBeforeRemove = ():
          | StorageRemoveSkipped
          | undefined => {
          if (
            options.isActiveSession?.(
              ref.runtimeSessionId,
              checked.fullPath,
              checked.realPath,
            )
          ) {
            return {
              status: "skipped",
              reason: "in_use",
              detail: "Session is active in memory",
            };
          }
          const stateNow = ctx.sessionState(ref);
          if (stateNow === "referenced") {
            return { status: "skipped", reason: "has_session" };
          }
          if (stateNow !== "unreferenced") {
            return {
              status: "skipped",
              reason: "unknown",
              detail: "Session reference state is unknown",
            };
          }
          let st: fs.Stats;
          try {
            st = fs.lstatSync(checked.realPath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException)?.code === "ENOENT") {
              return { status: "skipped", reason: "already_gone" };
            }
            return {
              status: "skipped",
              reason: "unknown",
              detail: "Cannot verify session file before removal",
            };
          }
          if (st.isSymbolicLink()) {
            return {
              status: "skipped",
              reason: "symlink",
              detail: "Symbolic link is never followed or removed",
            };
          }
          if (!st.isFile()) {
            return {
              status: "skipped",
              reason: "changed",
              detail: "Session file type changed before removal",
            };
          }
          if (st.mtimeMs !== target.mtimeMs || st.size !== target.size) {
            return {
              status: "skipped",
              reason: "changed",
              detail: "Session file changed after classification",
            };
          }
          return undefined;
        };

        // Pre-check before entering StorageFs.remove, and pass the same synchronous
        // recheck to execute right before rm with zero awaits in between (S2).
        const preSkip = recheckReleaseBeforeRemove();
        if (preSkip) {
          if (preSkip.reason === "has_session" || preSkip.reason === "unknown") {
            return preSkip;
          }
          lastSkip = preSkip;
          continue;
        }

        const removed = await ctx.fs.remove(checked.fullPath, {
          recheck: recheckReleaseBeforeRemove,
        });
        if (removed.status === "removed") {
          removedAny = true;
          freedBytes += removed.freedBytes;
          options.clearSessionFileCache?.(ref.runtimeSessionId, checked.fullPath);
        } else {
          if (removed.reason === "has_session" || removed.reason === "unknown") {
            return removed;
          }
          lastSkip = removed;
        }
      }

      if (removedAny) {
        return { status: "removed", freedBytes };
      }
      return lastSkip ?? { status: "skipped", reason: "already_gone" };
    },
  };
}
