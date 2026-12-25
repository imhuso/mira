import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Store, StoredEvent } from "@mira/store-api";
import type {
  GitDiffFileEntry,
  GitDiffResult,
  WorkspaceReadFileResult,
} from "./git-service.ts";
import { expandHomePath } from "./mira-config.ts";
import type { RpcContext } from "./rpc/types.ts";
import {
  applyHashlineOps,
  computeContentTag,
  parseHashlinePatch,
  type HashlineEditOp,
} from "./tools/hashline.ts";

interface EditHunkPair {
  readonly oldText: string;
  readonly newText: string;
}

interface TouchedFileState {
  readonly absPath: string;
  readonly realPath?: string;
  readonly displayPath: string;
  readonly isInsideTargetCwd: boolean;
  readonly aliases: Set<string>;
  reconstructedContent: string | null;
  readonly editHunks: EditHunkPair[];
  deleted: boolean;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

function hasGitSegment(filePath: string): boolean {
  return filePath.split(/[\\/]+/).includes(".git");
}

function toPosixPath(p: string): string {
  return p.split(path.sep).join("/");
}

function safeRealpath(target: string): string | undefined {
  try {
    if (fs.existsSync(target)) {
      return fs.realpathSync(target);
    }
    const parent = path.dirname(target);
    if (parent && parent !== target && fs.existsSync(parent)) {
      return path.join(fs.realpathSync(parent), path.basename(target));
    }
  } catch {
    // Ignore realpath resolution errors on deleted paths.
  }
  return undefined;
}

function resolveAgainstBase(rawPath: string, baseCwd: string): string {
  const expanded = expandHomePath(rawPath.trim());
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(baseCwd, expanded);
}

function extractRawPathFromInput(inp: Record<string, unknown>): string | null {
  for (const key of ["path", "file_path", "filePath", "Path", "TargetFile"]) {
    const v = inp[key];
    if (typeof v === "string" && v.trim().length > 0) {
      return v.trim();
    }
  }
  return null;
}

function normalizeStructuredHashlineEdits(
  rawEdits: readonly unknown[],
): HashlineEditOp[] {
  const ops: HashlineEditOp[] = [];
  for (const item of rawEdits) {
    if (!isRecord(item)) continue;
    if (
      typeof item.oldText === "string" ||
      typeof item.old_string === "string" ||
      typeof item.Target === "string"
    ) {
      continue;
    }
    const rawOp = typeof item.op === "string" ? item.op.toLowerCase() : "put";
    const op: "put" | "cut" | "insert" =
      rawOp === "cut" ? "cut" : rawOp === "insert" ? "insert" : "put";
    const startLine =
      typeof item.start === "number"
        ? Math.floor(item.start)
        : typeof item.line === "number"
          ? Math.floor(item.line)
          : -1;
    const endLine =
      typeof item.end === "number" ? Math.floor(item.end) : startLine;
    if (startLine < (op === "insert" ? 0 : 1)) {
      continue;
    }
    const content =
      typeof item.content === "string"
        ? item.content
        : typeof item.text === "string"
          ? item.text
          : "";
    const lines =
      op === "cut"
        ? []
        : content.length === 0
          ? []
          : content.replace(/\r\n/g, "\n").split("\n");
    ops.push({ op, startLine, endLine, lines });
  }
  return ops;
}

function splitContentLines(content: string): string[] {
  if (!content) return [];
  const rawLines = content.split(/\r?\n/);
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
    rawLines.pop();
  }
  return rawLines;
}

function buildAddedUnifiedPatch(
  displayPath: string,
  lines: readonly string[],
): string {
  if (lines.length === 0) {
    return (
      `diff --git a/${displayPath} b/${displayPath}\n` +
      `new file mode 100644\n` +
      `--- /dev/null\n` +
      `+++ b/${displayPath}\n`
    );
  }
  const body = lines.map((l) => `+${l}`).join("\n");
  return (
    `diff --git a/${displayPath} b/${displayPath}\n` +
    `new file mode 100644\n` +
    `--- /dev/null\n` +
    `+++ b/${displayPath}\n` +
    `@@ -0,0 +1,${lines.length} @@\n` +
    `${body}\n`
  );
}

function buildEditHunksUnifiedPatch(
  displayPath: string,
  hunks: readonly EditHunkPair[],
): { patch: string; additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  const sections: string[] = [
    `diff --git a/${displayPath} b/${displayPath}`,
    `--- a/${displayPath}`,
    `+++ b/${displayPath}`,
  ];
  for (const h of hunks) {
    const oldLines = splitContentLines(h.oldText);
    const newLines = splitContentLines(h.newText);
    if (oldLines.length === 0 && newLines.length === 0) continue;
    deletions += oldLines.length;
    additions += newLines.length;
    sections.push(
      `@@ -${oldLines.length > 0 ? 1 : 0},${oldLines.length} +${newLines.length > 0 ? 1 : 0},${newLines.length} @@`,
    );
    for (const l of oldLines) sections.push(`-${l}`);
    for (const l of newLines) sections.push(`+${l}`);
  }
  return {
    patch: additions > 0 || deletions > 0 ? `${sections.join("\n")}\n` : "",
    additions,
    deletions,
  };
}

function readSafeDiskFile(
  absPath: string,
  resolvedPathLabel: string,
  maxBytes = 512 * 1024,
): WorkspaceReadFileResult | null {
  if (hasGitSegment(absPath)) {
    return null;
  }
  try {
    if (!fs.existsSync(absPath)) {
      return null;
    }
    const realTarget = fs.realpathSync(absPath);
    if (hasGitSegment(realTarget)) {
      return null;
    }
    const stat = fs.statSync(realTarget);
    if (!stat.isFile()) {
      return null;
    }
    const truncated = stat.size > maxBytes;
    let buf: Buffer;
    if (truncated) {
      const fd = fs.openSync(realTarget, "r");
      try {
        buf = Buffer.alloc(maxBytes);
        const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
        buf = buf.subarray(0, bytesRead);
      } finally {
        fs.closeSync(fd);
      }
    } else {
      buf = fs.readFileSync(realTarget);
    }
    if (buf.includes(0)) {
      return {
        exists: true,
        resolvedPath: resolvedPathLabel,
        binary: true,
        totalLines: 0,
        content: "",
      };
    }
    const content = buf.toString("utf8");
    const lines = splitContentLines(content);
    return {
      exists: true,
      resolvedPath: resolvedPathLabel,
      ...(truncated ? { truncated: true } : {}),
      totalLines: lines.length,
      content,
    };
  } catch {
    return null;
  }
}

async function buildParentChildGraph(ctx: RpcContext): Promise<{
  readonly childrenByParent: ReadonlyMap<string, readonly string[]>;
  readonly parentByChild: ReadonlyMap<string, string>;
}> {
  const childrenByParent = new Map<string, string[]>();
  const parentByChild = new Map<string, string>();
  const addEdge = (parentId: string, childId: string) => {
    if (!parentId || !childId || parentId === childId) return;
    if (!parentByChild.has(childId)) {
      parentByChild.set(childId, parentId);
    }
    const list = childrenByParent.get(parentId);
    if (list) {
      if (!list.includes(childId)) list.push(childId);
    } else {
      childrenByParent.set(parentId, [childId]);
    }
  };

  for (const s of ctx.sessions.listSessions({ includeArchived: true })) {
    if (s.parentSessionId) {
      addEdge(s.parentSessionId, s.id);
    }
  }
  try {
    const agents = await ctx.agents.listAgents();
    for (const a of agents) {
      if (a.parentSessionId && a.childSessionId) {
        addEdge(a.parentSessionId, a.childSessionId);
      }
    }
  } catch {
    // Ignore unavailable agent store in isolated unit tests.
  }

  return { childrenByParent, parentByChild };
}

async function resolveScopeSessionIds(
  ctx: RpcContext,
  sessionId: string,
  mode: "subtree" | "family",
): Promise<readonly string[]> {
  const { childrenByParent, parentByChild } = await buildParentChildGraph(ctx);
  let startId = sessionId;
  if (mode === "family") {
    const seenUp = new Set<string>([startId]);
    while (parentByChild.has(startId)) {
      const nextParent = parentByChild.get(startId)!;
      if (seenUp.has(nextParent)) break;
      seenUp.add(nextParent);
      startId = nextParent;
    }
  }

  const ordered: string[] = [];
  const queue: string[] = [startId];
  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    ordered.push(cur);
    const kids = childrenByParent.get(cur);
    if (kids) {
      for (const k of kids) {
        if (!visited.has(k)) queue.push(k);
      }
    }
  }
  return ordered;
}

interface CachedSessionRelevantEvents {
  lastSeq: number;
  events: StoredEvent[];
}

const SESSION_EVENT_CACHE_MAX = 256;
const relevantEventsCacheByStore = new WeakMap<
  object,
  Map<string, CachedSessionRelevantEvents>
>();

function isFileChangeRelevantEvent(row: StoredEvent): boolean {
  const ev = unwrapRuntimeEvent(row);
  if (!ev) return false;
  return (
    ev.type === "file.changed" ||
    ev.type === "tool.start" ||
    ev.type === "tool.end"
  );
}

const FILE_CHANGE_EVENT_KINDS = ["file.changed", "tool.start", "tool.end"] as const;

async function readSessionStoredEvents(
  ctx: RpcContext,
  sessionId: string,
): Promise<readonly StoredEvent[]> {
  const store = ctx.kernel.services.tryGet<Store>("store");
  if (store) {
    try {
      let bySession = relevantEventsCacheByStore.get(store);
      if (!bySession) {
        bySession = new Map();
        relevantEventsCacheByStore.set(store, bySession);
      }
      const cached = bySession.get(sessionId);
      if (cached) {
        const delta = await store.events.read({
          streamId: sessionId,
          eventKinds: FILE_CHANGE_EVENT_KINDS,
          afterSeq: cached.lastSeq,
        });
        for (const row of delta) {
          if (row.seq > cached.lastSeq) {
            cached.lastSeq = row.seq;
          }
          if (isFileChangeRelevantEvent(row)) {
            cached.events.push(row);
          }
        }
        return cached.events;
      }
      const all = await store.events.read({
        streamId: sessionId,
        eventKinds: FILE_CHANGE_EVENT_KINDS,
      });
      let lastSeq = 0;
      const relevant: StoredEvent[] = [];
      for (const row of all) {
        if (row.seq > lastSeq) lastSeq = row.seq;
        if (isFileChangeRelevantEvent(row)) {
          relevant.push(row);
        }
      }
      if (bySession.size >= SESSION_EVENT_CACHE_MAX) {
        const oldest = bySession.keys().next().value;
        if (oldest !== undefined) bySession.delete(oldest);
      }
      bySession.set(sessionId, { lastSeq, events: relevant });
      return relevant;
    } catch {
      return [];
    }
  }
  try {
    return await ctx.sessions.getHistory(sessionId);
  } catch {
    return [];
  }
}

function unwrapRuntimeEvent(row: StoredEvent): Record<string, unknown> | null {
  if (!isRecord(row.payload)) return null;
  if (isRecord(row.payload.event) && typeof row.payload.event.type === "string") {
    return row.payload.event;
  }
  if (typeof row.payload.type === "string") {
    return row.payload;
  }
  return null;
}

async function collectTouchedFiles(
  ctx: RpcContext,
  targetCwd: string,
  sessionIds: readonly string[],
): Promise<readonly TouchedFileState[]> {
  const resolvedTargetCwd = path.resolve(
    expandHomePath(targetCwd || os.homedir()),
  );
  const realTargetCwd = safeRealpath(resolvedTargetCwd);
  const byKey = new Map<string, TouchedFileState>();

  // Pre-load child agent isolation metadata so isolated worktree paths map cleanly to repo-relative display paths.
  const isolationWorktreeBySession = new Map<string, string>();
  try {
    const agents = await ctx.agents.listAgents();
    for (const a of agents) {
      if (
        a.childSessionId &&
        isRecord(a.isolation) &&
        typeof a.isolation.worktreePath === "string"
      ) {
        isolationWorktreeBySession.set(
          a.childSessionId,
          path.resolve(a.isolation.worktreePath),
        );
      }
    }
  } catch {
    // Ignore when agent store is unavailable.
  }

  const ensureEntry = (rawPath: string, sid: string): TouchedFileState | null => {
    const trimmed = rawPath.trim();
    if (!trimmed) return null;
    const sess = ctx.sessions.getSession(sid);
    const sidCwd = path.resolve(
      expandHomePath(
        sess?.cwd ||
          isolationWorktreeBySession.get(sid) ||
          resolvedTargetCwd,
      ),
    );
    const absPath = resolveAgainstBase(trimmed, sidCwd);
    if (hasGitSegment(absPath)) return null;
    const realAbs = safeRealpath(absPath);
    if (realAbs && hasGitSegment(realAbs)) return null;

    const canonicalKey = realAbs ?? absPath;
    const existing = byKey.get(canonicalKey);
    if (existing) {
      existing.aliases.add(trimmed);
      existing.aliases.add(toPosixPath(absPath));
      if (realAbs) existing.aliases.add(toPosixPath(realAbs));
      return existing;
    }

    let isInsideTargetCwd = false;
    let displayPath = toPosixPath(absPath);

    const relToTarget = path.relative(resolvedTargetCwd, absPath);
    const relToRealTarget =
      realTargetCwd && realAbs
        ? path.relative(realTargetCwd, realAbs)
        : undefined;

    if (
      relToTarget &&
      !relToTarget.startsWith("..") &&
      !path.isAbsolute(relToTarget)
    ) {
      isInsideTargetCwd = true;
      displayPath = toPosixPath(relToTarget);
    } else if (
      relToRealTarget &&
      !relToRealTarget.startsWith("..") &&
      !path.isAbsolute(relToRealTarget)
    ) {
      isInsideTargetCwd = true;
      displayPath = toPosixPath(relToRealTarget);
    } else {
      const relToSid = path.relative(sidCwd, absPath);
      const belongsToSameProject =
        Boolean(
          sess?.projectCwd &&
            path.resolve(expandHomePath(sess.projectCwd)) === resolvedTargetCwd,
        ) || isolationWorktreeBySession.has(sid);
      if (
        belongsToSameProject &&
        relToSid &&
        !relToSid.startsWith("..") &&
        !path.isAbsolute(relToSid)
      ) {
        displayPath = toPosixPath(relToSid);
      }
    }

    const aliases = new Set<string>([
      trimmed,
      displayPath,
      toPosixPath(absPath),
    ]);
    if (realAbs) {
      aliases.add(toPosixPath(realAbs));
    }
    const relSid = path.relative(sidCwd, absPath);
    if (relSid && !relSid.startsWith("..") && !path.isAbsolute(relSid)) {
      aliases.add(toPosixPath(relSid));
    }

    const created: TouchedFileState = {
      absPath,
      ...(realAbs ? { realPath: realAbs } : {}),
      displayPath,
      isInsideTargetCwd,
      aliases,
      reconstructedContent: null,
      editHunks: [],
      deleted: false,
    };
    byKey.set(canonicalKey, created);
    return created;
  };

  const eventsBySession = await Promise.all(
    sessionIds.map(async (sid) => ({
      sid,
      events: await readSessionStoredEvents(ctx, sid),
    })),
  );

  for (const { sid, events } of eventsBySession) {
    if (events.length === 0) continue;

    const erroredToolIds = new Set<string>();
    for (const row of events) {
      const ev = unwrapRuntimeEvent(row);
      if (
        ev?.type === "tool.end" &&
        typeof ev.id === "string" &&
        typeof ev.error === "string" &&
        ev.error.length > 0
      ) {
        erroredToolIds.add(ev.id);
      }
    }

    for (const row of events) {
      const ev = unwrapRuntimeEvent(row);
      if (!ev) continue;

      if (ev.type === "file.changed" && typeof ev.path === "string") {
        const st = ensureEntry(ev.path, sid);
        if (st) st.deleted = false;
        continue;
      }

      if (ev.type !== "tool.start") continue;
      if (typeof ev.id === "string" && erroredToolIds.has(ev.id)) continue;

      const toolName =
        typeof ev.name === "string" ? ev.name.trim().toLowerCase() : "";
      const inp = isRecord(ev.input) ? ev.input : null;
      if (!inp) continue;

      if (
        toolName === "delete" ||
        toolName === "delete_file" ||
        toolName === "remove_file"
      ) {
        const rawPath = extractRawPathFromInput(inp);
        if (rawPath) {
          const st = ensureEntry(rawPath, sid);
          if (st) st.deleted = true;
        }
        continue;
      }

      if (
        toolName === "write" ||
        toolName === "write_file" ||
        toolName === "create" ||
        toolName === "create_file"
      ) {
        const rawPath = extractRawPathFromInput(inp);
        const content =
          typeof inp.content === "string"
            ? inp.content
            : typeof inp.Content === "string"
              ? inp.Content
              : undefined;
        if (rawPath && content !== undefined) {
          const st = ensureEntry(rawPath, sid);
          if (st) {
            st.reconstructedContent = content;
            st.deleted = false;
          }
        }
        continue;
      }

      if (
        toolName === "edit" ||
        toolName === "edit_file" ||
        toolName === "multi_edit" ||
        toolName === "replace" ||
        toolName === "patch" ||
        toolName === "apply_patch"
      ) {
        const topPath = extractRawPathFromInput(inp);

        // 1. Hashline patch string (`[path#TAG]\nPUT ...` via `patch` or `input`)
        const rawPatchField =
          typeof inp.patch === "string" && inp.patch.trim().length > 0
            ? inp.patch
            : typeof inp.input === "string" && inp.input.trim().length > 0
              ? inp.input
              : undefined;
        if (rawPatchField) {
          try {
            const blocks = parseHashlinePatch(rawPatchField);
            const sharedRegisters = new Map<string, readonly string[]>();
            for (const blk of blocks) {
              const targetPath = blk.path ?? topPath;
              if (!targetPath) continue;
              const st = ensureEntry(targetPath, sid);
              if (!st) continue;
              if (blk.removeFile) {
                st.deleted = true;
                continue;
              }
              st.deleted = false;
              if (st.reconstructedContent !== null && blk.ops.length > 0) {
                try {
                  const tag = computeContentTag(st.reconstructedContent);
                  const opsWithoutLineHashes = blk.ops.map((op) => ({
                    op: op.op,
                    startLine: op.startLine,
                    endLine: op.endLine,
                    ...(op.insertPos ? { insertPos: op.insertPos } : {}),
                    ...(op.register ? { register: op.register } : {}),
                    ...(op.pasteFromRegister
                      ? { pasteFromRegister: op.pasteFromRegister }
                      : {}),
                    lines: op.lines,
                  }));
                  const applied = applyHashlineOps(
                    st.displayPath,
                    st.reconstructedContent,
                    tag,
                    opsWithoutLineHashes,
                    { registers: sharedRegisters },
                  );
                  st.reconstructedContent = applied.newContent;
                } catch {
                  // Keep prior reconstructed snapshot on out-of-band edits.
                }
              } else {
                for (const op of blk.ops) {
                  if (op.lines.length > 0) {
                    st.editHunks.push({
                      oldText: "",
                      newText: op.lines.join("\n"),
                    });
                  }
                }
              }
              if (blk.moveTo) {
                const destSt = ensureEntry(blk.moveTo, sid);
                if (destSt) {
                  destSt.deleted = false;
                  destSt.reconstructedContent = st.reconstructedContent;
                }
                st.deleted = true;
              }
            }
          } catch {
            // Ignore non-hashline unified patch text.
          }
          continue;
        }

        if (!topPath) continue;
        const st = ensureEntry(topPath, sid);
        if (!st) continue;
        st.deleted = false;

        // 2. Multi-edit or structured hashline `edits` array
        if (Array.isArray(inp.edits) && inp.edits.length > 0) {
          const hashlineOps = normalizeStructuredHashlineEdits(inp.edits);
          if (hashlineOps.length > 0) {
            if (st.reconstructedContent !== null) {
              try {
                const tag = computeContentTag(st.reconstructedContent);
                const applied = applyHashlineOps(
                  st.displayPath,
                  st.reconstructedContent,
                  tag,
                  hashlineOps,
                );
                st.reconstructedContent = applied.newContent;
              } catch {
                // Keep prior reconstructed snapshot.
              }
            } else {
              for (const op of hashlineOps) {
                if (op.lines.length > 0) {
                  st.editHunks.push({
                    oldText: "",
                    newText: op.lines.join("\n"),
                  });
                }
              }
            }
          }

          for (const ed of inp.edits) {
            if (!isRecord(ed)) continue;
            const o =
              typeof ed.oldText === "string"
                ? ed.oldText
                : typeof ed.old_string === "string"
                  ? ed.old_string
                  : typeof ed.Target === "string"
                    ? ed.Target
                    : null;
            const n =
              typeof ed.newText === "string"
                ? ed.newText
                : typeof ed.new_string === "string"
                  ? ed.new_string
                  : typeof ed.Replacement === "string"
                    ? ed.Replacement
                    : null;
            if (o !== null && n !== null) {
              st.editHunks.push({ oldText: o, newText: n });
              if (
                st.reconstructedContent !== null &&
                o.length > 0 &&
                st.reconstructedContent.includes(o)
              ) {
                st.reconstructedContent = st.reconstructedContent.replace(o, n);
              }
            }
          }
          continue;
        }

        // 3. Single `oldText`/`newText` (`old_string`/`new_string`, `Target`/`Replacement`)
        const oldStr =
          typeof inp.oldText === "string"
            ? inp.oldText
            : typeof inp.old_string === "string"
              ? inp.old_string
              : typeof inp.Target === "string"
                ? inp.Target
                : null;
        const newStr =
          typeof inp.newText === "string"
            ? inp.newText
            : typeof inp.new_string === "string"
              ? inp.new_string
              : typeof inp.Replacement === "string"
                ? inp.Replacement
                : null;
        if (oldStr !== null && newStr !== null) {
          st.editHunks.push({ oldText: oldStr, newText: newStr });
          if (
            st.reconstructedContent !== null &&
            oldStr.length > 0 &&
            st.reconstructedContent.includes(oldStr)
          ) {
            st.reconstructedContent = st.reconstructedContent.replace(
              oldStr,
              newStr,
            );
          } else if (st.reconstructedContent === null && oldStr === "") {
            st.reconstructedContent = newStr;
          }
        }
      }
    }
  }

  return [...byKey.values()];
}

function matchesPathFilter(entry: TouchedFileState, filterPath: string): boolean {
  const clean = toPosixPath(filterPath.trim()).replace(/^\.\//, "");
  if (!clean) return true;
  for (const alias of entry.aliases) {
    const normAlias = alias.replace(/^\.\//, "");
    if (
      normAlias === clean ||
      normAlias.endsWith(`/${clean}`) ||
      clean.endsWith(`/${normAlias}`)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Appends non-Git files modified by `sessionId` (or its spawned subagents) —
 * such as `.gitignore`d temporary reports (`temp/...`), files in `/tmp`, or
 * non-Git files from cleaned-up worktrees — onto `git.diff` results.
 */
export async function augmentDiffWithSessionFiles(
  ctx: RpcContext,
  cwd: string,
  baseDiff: GitDiffResult,
  options: {
    readonly sessionId: string;
    readonly path?: string;
    readonly staged?: boolean;
  },
): Promise<GitDiffResult> {
  if (options.staged === true || !options.sessionId.trim()) {
    return baseDiff;
  }

  const sessionIds = await resolveScopeSessionIds(
    ctx,
    options.sessionId.trim(),
    "subtree",
  );
  const touched = await collectTouchedFiles(ctx, cwd, sessionIds);
  if (touched.length === 0) {
    return baseDiff;
  }

  const resolvedCwd = path.resolve(expandHomePath(cwd || "."));
  const trackedInCwd = baseDiff.isRepo
    ? await ctx.git.listTrackedFiles(resolvedCwd)
    : null;

  let trackedInProject: ReadonlySet<string> | null = null;
  if (!baseDiff.isRepo && !fs.existsSync(resolvedCwd)) {
    const projectCwd = ctx.sessions.getSession(options.sessionId)?.projectCwd;
    if (projectCwd) {
      const resolvedProj = path.resolve(expandHomePath(projectCwd));
      if (fs.existsSync(resolvedProj)) {
        trackedInProject = await ctx.git.listTrackedFiles(resolvedProj);
      }
    }
  }

  const existingPaths = new Set<string>();
  for (const f of baseDiff.files) {
    existingPaths.add(f.path);
  }
  const existingPathList = [...existingPaths];

  const extraFiles: GitDiffFileEntry[] = [];
  let extraPatch = "";

  for (const item of touched) {
    if (item.deleted) continue;
    if (options.path && !matchesPathFilter(item, options.path)) continue;
    if (existingPaths.has(item.displayPath)) continue;
    let suffixMatched = false;
    for (const p of existingPathList) {
      if (
        item.displayPath.endsWith(`/${p}`) ||
        p.endsWith(`/${item.displayPath}`)
      ) {
        suffixMatched = true;
        break;
      }
    }
    if (suffixMatched) {
      continue;
    }

    // Skip files already tracked in Git (their live diff is either in `baseDiff.files` or clean/committed).
    if (
      trackedInCwd &&
      item.isInsideTargetCwd &&
      trackedInCwd.has(item.displayPath)
    ) {
      continue;
    }
    if (trackedInProject?.has(item.displayPath)) {
      continue;
    }

    const diskRead = readSafeDiskFile(
      item.absPath,
      item.displayPath,
      256 * 1024,
    );
    if (diskRead?.exists) {
      existingPaths.add(item.displayPath);
      if (diskRead.binary) {
        extraFiles.push({
          path: item.displayPath,
          status: "untracked",
          additions: 0,
          deletions: 0,
          staged: false,
          unstaged: false,
          nonGit: true,
        });
      } else {
        const lines = splitContentLines(diskRead.content);
        extraFiles.push({
          path: item.displayPath,
          status: "untracked",
          additions: lines.length,
          deletions: 0,
          staged: false,
          unstaged: false,
          nonGit: true,
        });
        extraPatch += buildAddedUnifiedPatch(item.displayPath, lines);
      }
      continue;
    }

    // Reconstruct from write/edit history when temporary file or worktree was cleaned up.
    if (item.reconstructedContent !== null) {
      existingPaths.add(item.displayPath);
      const lines = splitContentLines(item.reconstructedContent);
      extraFiles.push({
        path: item.displayPath,
        status: "untracked",
        additions: lines.length,
        deletions: 0,
        staged: false,
        unstaged: false,
        nonGit: true,
      });
      extraPatch += buildAddedUnifiedPatch(item.displayPath, lines);
    } else if (item.editHunks.length > 0) {
      const built = buildEditHunksUnifiedPatch(item.displayPath, item.editHunks);
      if (built.patch) {
        existingPaths.add(item.displayPath);
        extraFiles.push({
          path: item.displayPath,
          status: "modified",
          additions: built.additions,
          deletions: built.deletions,
          staged: false,
          unstaged: false,
          nonGit: true,
        });
        extraPatch += built.patch;
      }
    }
  }

  if (extraFiles.length === 0) {
    return baseDiff;
  }

  return {
    isRepo: baseDiff.isRepo,
    files: [...baseDiff.files, ...extraFiles],
    patch: baseDiff.patch + extraPatch,
  };
}

/**
 * Resolves and reads a file explicitly modified by `sessionId` or any subagent
 * in its session family (supporting out-of-repo temporary files like `/tmp/...`
 * and files from cleaned-up worktrees without loosening workspace sandboxing
 * for arbitrary paths).
 */
export async function readSessionAuthorizedFile(
  ctx: RpcContext,
  rawCwd: string,
  rawPath: string,
  options: { readonly sessionId: string; readonly resolve?: boolean },
): Promise<WorkspaceReadFileResult | null> {
  const sessionId = options.sessionId.trim();
  const targetRaw = rawPath.trim();
  if (!sessionId || !targetRaw || hasGitSegment(targetRaw)) {
    return null;
  }

  const sessionIds = await resolveScopeSessionIds(ctx, sessionId, "family");
  const touched = await collectTouchedFiles(ctx, rawCwd, sessionIds);
  if (touched.length === 0) {
    return null;
  }

  const normQuery = toPosixPath(expandHomePath(targetRaw)).replace(/^\.\//, "");
  const realQuery = path.isAbsolute(normQuery)
    ? safeRealpath(normQuery)
    : undefined;

  // 1. Exact alias or realpath match
  let matched = touched.find((item) => {
    if (item.aliases.has(targetRaw) || item.aliases.has(normQuery)) {
      return true;
    }
    if (realQuery && item.realPath === realQuery) {
      return true;
    }
    return false;
  });

  // 2. Suffix match (e.g. `temp/2313/qa-1.md` matching `/worktrees/issue-2313/temp/2313/qa-1.md`)
  if (!matched) {
    const cleanSuffix = normQuery.replace(/^\/+/, "");
    if (cleanSuffix) {
      matched = touched.find((item) =>
        [...item.aliases].some(
          (a) => a === cleanSuffix || a.endsWith(`/${cleanSuffix}`),
        ),
      );
    }
  }

  // 3. Optional basename resolution when `resolve: true` and unambiguous
  if (!matched && options.resolve) {
    const base = path.posix.basename(normQuery);
    if (base) {
      const candidates = touched.filter(
        (item) => path.posix.basename(item.displayPath) === base,
      );
      if (candidates.length === 1) {
        matched = candidates[0];
      }
    }
  }

  if (!matched) {
    return null;
  }

  const diskRead = readSafeDiskFile(matched.absPath, matched.displayPath);
  if (diskRead?.exists) {
    return diskRead;
  }

  if (matched.reconstructedContent !== null) {
    const lines = splitContentLines(matched.reconstructedContent);
    return {
      exists: true,
      resolvedPath: matched.displayPath,
      reconstructed: true,
      totalLines: lines.length,
      content: matched.reconstructedContent,
    };
  }

  return null;
}
