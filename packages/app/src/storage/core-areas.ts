import * as fs from "node:fs";
import * as path from "node:path";
import type {
  StorageArea,
  StorageContext,
  StorageItem,
  StorageKeepReason,
  StorageKeptItem,
  StorageRemoveRecheckInfo,
  StorageRemoveResult,
  StorageRemoveSkipped,
  StorageSessionRef,
} from "@mira/storage-api";
import type { Store } from "@mira/store-api";
import type { BrowserService } from "../browser/browser-service.ts";
import { PINNED_CFT_VERSION } from "../browser/cdp-pipe.ts";
import type { DaemonService } from "../daemon/daemon-service.ts";
import {
  coreVersionsDir,
  selectPrunableVersions,
} from "../daemon/version-layout.ts";
import type { SessionService, WorktreePruneItem } from "../session-service.ts";
import {
  isSameOrInside,
  measurePathSize,
  normalizeForCompare,
} from "./storage-fs.ts";

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ONE_HOUR_MS = 60 * 60 * 1000;
const ACTIVE_LOG_RECENT_MS = 5 * 60 * 1000;

/** Strictly regenerable Chromium cache directories under a profile's `user-data`. */
const CHROMIUM_TOP_CACHE_DIRS: readonly string[] = [
  "GrShaderCache",
  "GraphiteDawnCache",
  "ShaderCache",
  "component_crx_cache",
  "extensions_crx_cache",
  "Crashpad",
];

/** Strictly regenerable Chromium cache directories under `user-data/<ProfileDir>`. */
const CHROMIUM_PROFILE_CACHE_DIRS: readonly string[] = [
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "blob_storage",
];

const TREE_MTIME_YIELD_BATCH = 64;

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/**
 * Computes the maximum `mtimeMs` across a file or directory tree without following symlinks.
 * Periodically yields to the event loop so scanning deep trees does not stall Core.
 * On non-ENOENT read errors, conservatively returns at least `now` (S3).
 */
async function measureTreeMaxMtimeMs(
  targetPath: string,
  initialStat: fs.Stats,
  now: number,
  signal?: AbortSignal,
): Promise<number> {
  let maxMtimeMs = initialStat.mtimeMs;
  if (!initialStat.isDirectory() || initialStat.isSymbolicLink()) {
    return maxMtimeMs;
  }
  const stack: string[] = [targetPath];
  let visited = 0;
  while (stack.length > 0) {
    if (signal?.aborted) {
      return maxMtimeMs;
    }
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        return Math.max(maxMtimeMs, now);
      }
      continue;
    }
    for (const entry of entries) {
      if (signal?.aborted) {
        return maxMtimeMs;
      }
      visited++;
      if (visited % TREE_MTIME_YIELD_BATCH === 0) {
        await yieldToEventLoop();
      }
      if (entry.isSymbolicLink()) {
        continue;
      }
      const full = path.join(dir, entry.name);
      let st: fs.Stats;
      try {
        st = await fs.promises.lstat(full);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          maxMtimeMs = Math.max(maxMtimeMs, now);
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        continue;
      }
      if (st.mtimeMs > maxMtimeMs) {
        maxMtimeMs = st.mtimeMs;
      }
      if (st.isDirectory()) {
        stack.push(full);
      }
    }
  }
  return maxMtimeMs;
}

const ACTIVE_CORE_LOG_BASENAMES: ReadonlySet<string> = new Set([
  "core.out.log",
  "core.err.log",
  "core.log",
  "core.stdout.log",
  "core.stderr.log",
  "daemon.log",
]);

function isSafeSingleSegment(name: string): boolean {
  return (
    name.length > 0 &&
    name !== "." &&
    name !== ".." &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("\0")
  );
}

function mapWorktreeRetainReason(
  reason: WorktreePruneItem["retainReason"],
): StorageKeepReason {
  switch (reason) {
    case "locked":
      return "locked";
    case "running":
      return "running";
    case "in_use":
      return "in_use";
    case "dirty":
      return "dirty";
    case "untracked":
      return "untracked";
    case "unpushed":
      return "unpushed";
    default:
      return "unknown";
  }
}

export interface CoreAreasDeps {
  readonly miraHome: string;
  readonly sessions: SessionService;
  readonly getStore: () => Store | undefined;
  readonly browser?: BrowserService;
  readonly daemon?: DaemonService;
  readonly getContributedRoots: () => readonly string[];
  readonly estimateSessionBytes: (
    refs: readonly StorageSessionRef[],
    ctx: StorageContext,
  ) => Promise<number>;
  readonly getActiveLogPaths: () => ReadonlySet<string>;
}

export interface CoreAreasResult {
  readonly areas: readonly StorageArea[];
  /** Paths accounted for by Core areas so the `other` remainder never double-counts them. */
  readonly accountedRoots: readonly string[];
}

export function isActiveLogFile(
  fullPath: string,
  mtimeMs: number,
  now: number,
  activeLogPaths: ReadonlySet<string>,
): boolean {
  if (activeLogPaths.has(normalizeForCompare(fullPath))) {
    return true;
  }
  const base = path.basename(fullPath).toLowerCase();
  if (ACTIVE_CORE_LOG_BASENAMES.has(base) || base.endsWith(".lock")) {
    return true;
  }
  if (now - mtimeMs < ACTIVE_LOG_RECENT_MS) {
    return true;
  }
  return false;
}

function resolveAllowedBrowserCachePath(
  userDataDir: string,
  relCachePath: string,
): string | null {
  const normRel = relCachePath.split("\\").join("/");
  if (normRel.includes("..") || normRel.startsWith("/")) {
    return null;
  }
  if (CHROMIUM_TOP_CACHE_DIRS.includes(normRel)) {
    return path.join(userDataDir, normRel);
  }
  const slashIdx = normRel.indexOf("/");
  if (slashIdx <= 0) {
    return null;
  }
  const profileSubdir = normRel.slice(0, slashIdx);
  const rest = normRel.slice(slashIdx + 1);
  if (
    profileSubdir !== "Default" &&
    !/^Profile \d+$/.test(profileSubdir)
  ) {
    return null;
  }
  if (!CHROMIUM_PROFILE_CACHE_DIRS.includes(rest)) {
    return null;
  }
  return path.join(userDataDir, profileSubdir, ...rest.split("/"));
}

export function createCoreStorageAreas(deps: CoreAreasDeps): CoreAreasResult {
  const miraHome = path.resolve(deps.miraHome);
  const sqliteFiles = [
    path.join(miraHome, "state.sqlite"),
    path.join(miraHome, "state.sqlite-wal"),
    path.join(miraHome, "state.sqlite-shm"),
  ];
  const worktreesRoot = path.join(miraHome, "worktrees");
  const coreDir = path.join(miraHome, "core");
  const versionsRoot = coreVersionsDir(miraHome);
  const runtimesRoot = path.join(miraHome, "runtimes");
  const browserRoot = path.join(miraHome, "browser");
  const browserProfilesRoot = path.join(browserRoot, "profiles");
  const browserChromeRoot = path.join(browserRoot, "chrome");
  const browserEphemeralRoot = path.join(browserRoot, "ephemeral-host");
  const tmpRoot = path.join(miraHome, "tmp");
  const logsRoot = path.join(miraHome, "logs");

  // -------------------------------------------------------------------------
  // 1. Sessions & Database
  // -------------------------------------------------------------------------
  const sessionsArea: StorageArea = {
    id: "sessions",
    label: { en: "Sessions & Database", zh: "会话与数据库" },
    roots: [],
    async usage(ctx) {
      let bytes = 0;
      for (const filePath of sqliteFiles) {
        bytes += await ctx.fs.size(filePath, ctx.signal);
      }
      return { bytes };
    },
    categories: [
      {
        id: "sessions.archived",
        label: { en: "Archived sessions", zh: "已归档会话" },
        description: {
          en: "Permanently delete old archived sessions, their transcripts, and unreferenced runtime files. Cannot be undone.",
          zh: "永久删除旧的已归档会话、对话记录以及不再被引用的运行时文件，删除后无法恢复。",
        },
        content: true,
        ageApplies: true,
        async scan(ctx) {
          const res = await deps.sessions.cleanSessions({
            mode: "dispose",
            dryRun: true,
            archivedOnly: true,
            includeArchived: true,
            olderThanMs: ctx.olderThanMs,
            now: ctx.now,
          });
          const items: StorageItem[] = [];
          for (const sid of res.sessionIds) {
            if (ctx.signal.aborted) break;
            const summary = deps.sessions.getSession(sid);
            const refs = deps.sessions.collectRuntimeRefsForSessionTree(sid);
            const bytes = await deps.estimateSessionBytes(refs, ctx);
            items.push({
              id: sid,
              label: summary?.title?.trim() || sid,
              bytes,
              lastUsedAt:
                summary?.archivedAt ?? summary?.lastActiveAt ?? summary?.createdAt,
            });
          }
          const kept: StorageKeptItem[] = (res.skippedDetails ?? []).map((s) => ({
            id: s.sessionId,
            label: s.title.trim() || s.sessionId,
            bytes: null,
            ...(s.lastUsedAt !== undefined ? { lastUsedAt: s.lastUsedAt } : {}),
            reason: s.reason,
            ...(s.detail ? { detail: s.detail } : {}),
          }));
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!itemId || !isSafeSingleSegment(itemId)) {
            return { status: "skipped", reason: "already_gone" };
          }
          const summary = deps.sessions.getSession(itemId);
          if (!summary) {
            return { status: "skipped", reason: "already_gone" };
          }
          const refs = deps.sessions.collectRuntimeRefsForSessionTree(itemId);
          const estBytes = await deps.estimateSessionBytes(refs, ctx);
          const res = await deps.sessions.cleanSessions({
            mode: "dispose",
            dryRun: false,
            archivedOnly: true,
            includeArchived: true,
            sessionIds: [itemId],
            olderThanMs: ctx.olderThanMs,
            now: ctx.now,
          });
          if (res.failedItems && res.failedItems.length > 0) {
            throw new Error(res.failedItems[0]!.error);
          }
          if (res.sessionIds.includes(itemId)) {
            const afterBytes = await deps.estimateSessionBytes(refs, ctx);
            return {
              status: "removed",
              freedBytes: Math.max(0, estBytes - afterBytes),
            };
          }
          const skipped = res.skippedDetails?.find((s) => s.sessionId === itemId);
          if (skipped) {
            return {
              status: "skipped",
              reason: skipped.reason,
              ...(skipped.detail ? { detail: skipped.detail } : {}),
            };
          }
          return { status: "skipped", reason: "changed" };
        },
      },
      {
        id: "sessions.subagents",
        label: { en: "Finished subagent sessions", zh: "已结束的子代理会话" },
        description: {
          en: "Permanently delete finished subagent sessions and their transcripts. Only terminal subagents without active isolation or pinned/busy ancestors are included.",
          zh: "永久删除已结束的子代理会话及记录。仅包含已终止且无未处理隔离改动、无置顶或运行中父子会话的子代理。",
        },
        content: true,
        ageApplies: true,
        async scan(ctx) {
          const res = await deps.sessions.cleanSessions({
            mode: "dispose",
            dryRun: true,
            targetKind: "subagents",
            olderThanMs: ctx.olderThanMs,
            now: ctx.now,
          });
          const items: StorageItem[] = [];
          for (const sid of res.sessionIds) {
            if (ctx.signal.aborted) break;
            const summary = deps.sessions.getSession(sid);
            const refs = deps.sessions.collectRuntimeRefsForSessionTree(sid);
            const bytes = await deps.estimateSessionBytes(refs, ctx);
            items.push({
              id: sid,
              label: summary?.title?.trim() || sid,
              bytes,
              lastUsedAt:
                summary?.archivedAt ?? summary?.lastActiveAt ?? summary?.createdAt,
            });
          }
          const kept: StorageKeptItem[] = (res.skippedDetails ?? []).map((s) => ({
            id: s.sessionId,
            label: s.title.trim() || s.sessionId,
            bytes: null,
            ...(s.lastUsedAt !== undefined ? { lastUsedAt: s.lastUsedAt } : {}),
            reason: s.reason,
            ...(s.detail ? { detail: s.detail } : {}),
          }));
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!itemId || !isSafeSingleSegment(itemId)) {
            return { status: "skipped", reason: "already_gone" };
          }
          const summary = deps.sessions.getSession(itemId);
          if (!summary) {
            return { status: "skipped", reason: "already_gone" };
          }
          const refs = deps.sessions.collectRuntimeRefsForSessionTree(itemId);
          const estBytes = await deps.estimateSessionBytes(refs, ctx);
          const res = await deps.sessions.cleanSessions({
            mode: "dispose",
            dryRun: false,
            targetKind: "subagents",
            sessionIds: [itemId],
            olderThanMs: ctx.olderThanMs,
            now: ctx.now,
          });
          if (res.failedItems && res.failedItems.length > 0) {
            throw new Error(res.failedItems[0]!.error);
          }
          if (res.sessionIds.includes(itemId)) {
            const afterBytes = await deps.estimateSessionBytes(refs, ctx);
            return {
              status: "removed",
              freedBytes: Math.max(0, estBytes - afterBytes),
            };
          }
          const skipped = res.skippedDetails?.find((s) => s.sessionId === itemId);
          if (skipped) {
            return {
              status: "skipped",
              reason: skipped.reason,
              ...(skipped.detail ? { detail: skipped.detail } : {}),
            };
          }
          return { status: "skipped", reason: "changed" };
        },
      },
      {
        id: "database.compact",
        label: { en: "Database compaction", zh: "数据库整理" },
        description: {
          en: "Reclaim unused space inside state.sqlite without deleting session content. Prefers incremental compaction; a full VACUUM only runs when no session is running.",
          zh: "回收 state.sqlite 内部空闲空间，不删除任何会话内容。优先使用增量整理；仅在没有运行中会话时才会执行完整 VACUUM。",
        },
        content: false,
        ageApplies: false,
        async scan() {
          const store = deps.getStore();
          const reclaimable = store?.reclaimableBytes?.() ?? 0;
          if (reclaimable <= 0) {
            return { items: [], kept: [] };
          }
          return {
            items: [
              {
                id: "sqlite-compact",
                label: "state.sqlite",
                bytes: reclaimable,
              },
            ],
            kept: [],
          };
        },
        async remove(itemId): Promise<StorageRemoveResult> {
          if (itemId !== "sqlite-compact") {
            return { status: "skipped", reason: "already_gone" };
          }
          const store = deps.getStore();
          if (!store?.compactStorage) {
            return { status: "skipped", reason: "already_gone" };
          }
          // S9: Database compaction from the storage page must NEVER prune session content.
          const incremental = store.compactStorage({
            prune: false,
            vacuum: false,
          });
          let totalReclaimed = Math.max(0, incremental.reclaimedBytes);
          const remaining = store.reclaimableBytes?.() ?? 0;
          // Prefer incremental vacuum; only attempt full VACUUM when significant free space
          // remains AND no session is currently running (full VACUUM blocks the event loop).
          if (
            remaining >= 1024 * 1024 &&
            totalReclaimed === 0 &&
            !deps.sessions.hasRunningTurns()
          ) {
            const full = store.compactStorage({ prune: false, vacuum: true });
            totalReclaimed += Math.max(0, full.reclaimedBytes);
          }
          return { status: "removed", freedBytes: totalReclaimed };
        },
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 2. Git Worktrees
  // -------------------------------------------------------------------------
  const worktreesArea: StorageArea = {
    id: "worktrees",
    label: { en: "Git Worktrees", zh: "Git 工作树" },
    // Worktrees are removed strictly via `git worktree remove` (S4), never `StorageFs.remove`.
    roots: [],
    async usage(ctx) {
      return { bytes: await ctx.fs.size(worktreesRoot, ctx.signal) };
    },
    categories: [
      {
        id: "worktrees.unused",
        label: { en: "Unused managed worktrees", zh: "未使用的托管工作树" },
        description: {
          en: "Remove clean, pushed managed worktrees that are no longer used by active sessions.",
          zh: "清理不再被活跃会话使用、且无未提交或未推送改动的托管工作树。",
        },
        content: false,
        ageApplies: false,
        async scan(ctx) {
          const preview = await deps.sessions.pruneWorktrees({
            dryRun: true,
            now: ctx.now,
          });
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];
          for (const entry of preview.items) {
            if (ctx.signal.aborted) break;
            const bytes = await ctx.fs.size(entry.path, ctx.signal);
            const label = entry.branch
              ? `${path.basename(entry.path)} (${entry.branch})`
              : path.basename(entry.path);
            if (entry.action === "would_remove") {
              items.push({ id: entry.path, label, bytes });
            } else if (entry.action === "retained") {
              kept.push({
                id: entry.path,
                label,
                bytes,
                reason: mapWorktreeRetainReason(entry.retainReason),
                ...(entry.error ? { detail: entry.error } : {}),
              });
            }
          }
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!itemId) {
            return { status: "skipped", reason: "already_gone" };
          }
          const beforeBytes = await ctx.fs.size(itemId, ctx.signal);
          const res = await deps.sessions.pruneWorktrees({
            dryRun: false,
            paths: [itemId],
            now: ctx.now,
          });
          const targetNorm = normalizeForCompare(itemId);
          const matched = res.items.find(
            (i) => normalizeForCompare(i.path) === targetNorm,
          );
          if (!matched) {
            return { status: "skipped", reason: "already_gone" };
          }
          if (matched.action === "removed") {
            return { status: "removed", freedBytes: beforeBytes };
          }
          if (matched.retainReason === "remove_failed") {
            throw new Error(matched.error ?? "Failed to remove worktree");
          }
          return {
            status: "skipped",
            reason: mapWorktreeRetainReason(matched.retainReason),
            ...(matched.error ? { detail: matched.error } : {}),
          };
        },
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 3. Core Versions
  // -------------------------------------------------------------------------
  const coreVersionsArea: StorageArea = {
    id: "core-versions",
    label: { en: "Core Versions", zh: "Core 版本" },
    roots: [versionsRoot],
    async usage(ctx) {
      return { bytes: await ctx.fs.size(coreDir, ctx.signal) };
    },
    categories: [
      {
        id: "core.versions",
        label: { en: "Old Core versions", zh: "旧版 Core" },
        description: {
          en: "Remove old Core version directories and leftover .staging-* folders older than 24 hours. Current, previous, and pending-upgrade versions are always kept.",
          zh: "清理旧版 Core 目录以及超过 24 小时的 .staging-* 暂存残留。当前版本、上一版本与升级中涉及的版本始终保留。",
        },
        content: false,
        ageApplies: false,
        minAgeMs: ONE_DAY_MS,
        async scan(ctx) {
          // S8: Never call DaemonService.listVersions() (it prunes on read).
          const inFlightId = deps.daemon?.getInFlightUpgradeVersionId?.();
          const selection = selectPrunableVersions(miraHome, {
            keepRecent: 0,
            now: ctx.now,
            stagingMinAgeMs: ONE_DAY_MS,
            ...(inFlightId ? { pendingVersionIds: new Set([inFlightId]) } : {}),
          });
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];
          for (const entry of selection.removable) {
            if (ctx.signal.aborted) break;
            items.push({
              id: entry.id,
              label: entry.version,
              bytes: await ctx.fs.size(entry.dir, ctx.signal),
              lastUsedAt: entry.installedAtMs,
            });
          }
          for (const staging of selection.stagingRemovable) {
            if (ctx.signal.aborted) break;
            items.push({
              id: staging.name,
              label: staging.name,
              bytes: await ctx.fs.size(staging.dir, ctx.signal),
              lastUsedAt: staging.mtimeMs,
            });
          }
          for (const entry of selection.kept) {
            if (ctx.signal.aborted) break;
            kept.push({
              id: entry.id,
              label: entry.version,
              bytes: await ctx.fs.size(entry.dir, ctx.signal),
              lastUsedAt: entry.installedAtMs,
              reason: entry.reason ?? "in_use",
            });
          }
          for (const staging of selection.stagingKept) {
            if (ctx.signal.aborted) break;
            kept.push({
              id: staging.name,
              label: staging.name,
              bytes: await ctx.fs.size(staging.dir, ctx.signal),
              lastUsedAt: staging.mtimeMs,
              reason: "too_recent",
            });
          }
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!isSafeSingleSegment(itemId)) {
            return { status: "skipped", reason: "outside_root" };
          }
          const targetPath = path.join(versionsRoot, itemId);
          const checkCoreVersionSync = (
            info?: StorageRemoveRecheckInfo,
            initialStagingMaxMtimeMs?: number,
          ): StorageRemoveSkipped | undefined => {
            const inFlightId = deps.daemon?.getInFlightUpgradeVersionId?.();
            const selection = selectPrunableVersions(miraHome, {
              keepRecent: 0,
              now: Date.now(),
              stagingMinAgeMs: ONE_DAY_MS,
              ...(inFlightId ? { pendingVersionIds: new Set([inFlightId]) } : {}),
            });
            const keptVersion = selection.kept.find((e) => e.id === itemId);
            if (keptVersion) {
              return {
                status: "skipped",
                reason: keptVersion.reason ?? "in_use",
              };
            }
            const keptStaging = selection.stagingKept.find(
              (e) => e.name === itemId,
            );
            if (keptStaging) {
              return { status: "skipped", reason: "too_recent" };
            }
            const stagingEntry = selection.stagingRemovable.find(
              (e) => e.name === itemId,
            );
            const isRemovable =
              selection.removable.some((e) => e.id === itemId) ||
              stagingEntry !== undefined;
            if (!isRemovable) {
              return { status: "skipped", reason: "already_gone" };
            }
            if (stagingEntry && info && initialStagingMaxMtimeMs !== undefined) {
              if (info.measurementIncomplete) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Could not verify staging directory modification times",
                };
              }
              if (
                info.maxMtimeMs !== undefined &&
                info.maxMtimeMs > initialStagingMaxMtimeMs
              ) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Staging directory was modified before removal",
                };
              }
            }
            return undefined;
          };

          const preSkip = checkCoreVersionSync();
          if (preSkip) {
            return preSkip;
          }

          let initialStagingMaxMtimeMs: number | undefined;
          if (itemId.includes(".staging-")) {
            let st: fs.Stats;
            try {
              st = await fs.promises.lstat(targetPath);
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                return { status: "skipped", reason: "already_gone" };
              }
              throw err;
            }
            if (st.isSymbolicLink()) {
              return { status: "skipped", reason: "symlink" };
            }
            initialStagingMaxMtimeMs = await measureTreeMaxMtimeMs(
              targetPath,
              st,
              Date.now(),
              ctx.signal,
            );
          }

          return ctx.fs.remove(targetPath, {
            recheck: (info) =>
              checkCoreVersionSync(info, initialStagingMaxMtimeMs),
          });
        },
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 4. Managed Runtime Install Leftovers
  // -------------------------------------------------------------------------
  const runtimesInstallArea: StorageArea = {
    id: "runtimes-install",
    label: { en: "Managed Runtimes", zh: "托管运行时" },
    roots: [runtimesRoot],
    async usage(ctx) {
      // Exclude any roots already claimed by contributed runtime storage areas so nothing is double-counted.
      const excluded = new Set<string>();
      const addExcluded = (p: string) => {
        excluded.add(normalizeForCompare(p));
        try {
          excluded.add(normalizeForCompare(fs.realpathSync(p)));
        } catch {
          // Path may not exist yet.
        }
      };
      for (const root of deps.getContributedRoots()) {
        if (isSameOrInside(runtimesRoot, root)) {
          addExcluded(root);
        } else {
          try {
            const realRoot = fs.realpathSync(root);
            const realRuntimes = fs.realpathSync(runtimesRoot);
            if (isSameOrInside(realRuntimes, realRoot)) {
              addExcluded(root);
            }
          } catch {
            // ignore
          }
        }
      }
      return {
        bytes: await measurePathSize(runtimesRoot, ctx.signal, {
          excludePaths: excluded,
        }),
      };
    },
    categories: [
      {
        id: "runtimes.leftovers",
        label: { en: "Runtime install leftovers", zh: "运行时安装残留" },
        description: {
          en: "Remove leftover temporary install and backup directories (.install-*, .bin-old-*) older than 24 hours. Installed runtime binaries (bin) are never removed.",
          zh: "清理超过 24 小时的运行时临时安装与备份残留目录（.install-*、.bin-old-*）。已安装的运行时二进制目录（bin）绝不会被删除。",
        },
        content: false,
        ageApplies: false,
        minAgeMs: ONE_DAY_MS,
        async scan(ctx) {
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];
          let runtimeDirs: fs.Dirent[];
          try {
            runtimeDirs = await fs.promises.readdir(runtimesRoot, {
              withFileTypes: true,
            });
          } catch {
            return { items, kept };
          }
          for (const rtDir of runtimeDirs) {
            if (ctx.signal.aborted) break;
            if (!rtDir.isDirectory() || rtDir.isSymbolicLink()) continue;
            const rtPath = path.join(runtimesRoot, rtDir.name);
            let subEntries: fs.Dirent[];
            try {
              subEntries = await fs.promises.readdir(rtPath, {
                withFileTypes: true,
              });
            } catch {
              continue;
            }
            for (const sub of subEntries) {
              if (ctx.signal.aborted) break;
              const fullPath = path.join(rtPath, sub.name);
              const id = `${rtDir.name}/${sub.name}`;
              if (sub.name === "bin") {
                kept.push({
                  id,
                  label: id,
                  bytes: await ctx.fs.size(fullPath, ctx.signal),
                  reason: "in_use",
                  detail: "Active managed runtime binaries",
                });
                continue;
              }
              if (
                !sub.name.startsWith(".install-") &&
                !sub.name.startsWith(".bin-old-")
              ) {
                continue;
              }
              if (sub.isSymbolicLink()) {
                kept.push({
                  id,
                  label: id,
                  bytes: 0,
                  reason: "symlink",
                });
                continue;
              }
              let mtimeMs = ctx.now;
              try {
                mtimeMs = (await fs.promises.lstat(fullPath)).mtimeMs;
              } catch {
                continue;
              }
              const bytes = await ctx.fs.size(fullPath, ctx.signal);
              if (ctx.now - mtimeMs >= ONE_DAY_MS) {
                items.push({ id, label: id, bytes, lastUsedAt: mtimeMs });
              } else {
                kept.push({
                  id,
                  label: id,
                  bytes,
                  lastUsedAt: mtimeMs,
                  reason: "too_recent",
                });
              }
            }
          }
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          const parts = itemId.split("/");
          if (
            parts.length !== 2 ||
            !isSafeSingleSegment(parts[0]!) ||
            !isSafeSingleSegment(parts[1]!)
          ) {
            return { status: "skipped", reason: "outside_root" };
          }
          const [rtId, entryName] = parts as [string, string];
          if (entryName === "bin") {
            return { status: "skipped", reason: "in_use" };
          }
          if (
            !entryName.startsWith(".install-") &&
            !entryName.startsWith(".bin-old-")
          ) {
            return { status: "skipped", reason: "protected" };
          }
          const fullPath = path.join(runtimesRoot, rtId, entryName);
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(fullPath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              return { status: "skipped", reason: "already_gone" };
            }
            throw err;
          }
          if (st.isSymbolicLink()) {
            return { status: "skipped", reason: "symlink" };
          }
          const initialMaxMtimeMs = await measureTreeMaxMtimeMs(
            fullPath,
            st,
            Date.now(),
            ctx.signal,
          );
          if (Date.now() - st.mtimeMs < ONE_DAY_MS) {
            return { status: "skipped", reason: "too_recent" };
          }
          return ctx.fs.remove(fullPath, {
            recheck: (info) => {
              let curStat: fs.Stats;
              try {
                curStat = fs.lstatSync(fullPath);
              } catch (err) {
                if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                  return { status: "skipped", reason: "already_gone" };
                }
                throw err;
              }
              if (curStat.isSymbolicLink()) {
                return { status: "skipped", reason: "symlink" };
              }
              if (Date.now() - curStat.mtimeMs < ONE_DAY_MS) {
                return { status: "skipped", reason: "too_recent" };
              }
              if (info.measurementIncomplete) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Could not verify directory modification times",
                };
              }
              const newestMtime = Math.max(
                curStat.mtimeMs,
                info.maxMtimeMs ?? 0,
              );
              if (newestMtime > initialMaxMtimeMs) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Directory was modified before removal",
                };
              }
              if (!st.isDirectory() && info.measuredBytes !== st.size) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "File was modified before removal",
                };
              }
              return undefined;
            },
          });
        },
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 5. Built-in Browser
  // -------------------------------------------------------------------------
  const resolveActiveBrowserEngineVersions = (): ReadonlySet<string> => {
    const active = new Set<string>([PINNED_CFT_VERSION]);
    try {
      const status = deps.browser?.getEngineStatus();
      if (status?.managedVersion) {
        active.add(status.managedVersion);
      }
      for (const bin of [status?.activeBinary, status?.managedPath]) {
        if (!bin) continue;
        const rel = path.relative(browserChromeRoot, path.resolve(bin));
        if (rel && !rel.startsWith("..") && !path.isAbsolute(rel)) {
          const firstSeg = rel.split(path.sep)[0];
          if (firstSeg) active.add(firstSeg);
        }
      }
    } catch {
      // Keep PINNED_CFT_VERSION protected even if browser status probe fails.
    }
    return active;
  };

  const browserArea: StorageArea = {
    id: "browser",
    label: { en: "Built-in Browser", zh: "内置浏览器" },
    roots: [browserProfilesRoot, browserChromeRoot, browserEphemeralRoot],
    async usage(ctx) {
      return { bytes: await ctx.fs.size(browserRoot, ctx.signal) };
    },
    categories: [
      {
        id: "browser.cache",
        label: { en: "Browser caches", zh: "浏览器缓存" },
        description: {
          en: "Remove regenerable Chromium cache folders of idle browser profiles. Cookies, logins, local storage, downloads, screenshots, and snapshots are never removed.",
          zh: "清理空闲浏览器配置中可重新生成的 Chromium 缓存目录。Cookie、登录态、本地存储、下载、截图与快照绝不会被删除。",
        },
        content: false,
        ageApplies: false,
        async scan(ctx) {
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];

          // Scan browser profiles
          let profileEntries: fs.Dirent[] = [];
          try {
            profileEntries = await fs.promises.readdir(browserProfilesRoot, {
              withFileTypes: true,
            });
          } catch {
            // No profiles dir yet
          }

          for (const prof of profileEntries) {
            if (ctx.signal.aborted) break;
            if (!prof.isDirectory() || prof.isSymbolicLink()) continue;
            const profileId = prof.name;
            const profileDir = path.join(browserProfilesRoot, profileId);
            const userDataDir = path.join(profileDir, "user-data");
            const busy = deps.browser
              ? deps.browser.profiles.isProfileBusy(profileId)
              : true;

            const cacheRelPaths: string[] = [];
            for (const topCache of CHROMIUM_TOP_CACHE_DIRS) {
              const full = path.join(userDataDir, topCache);
              try {
                const st = await fs.promises.lstat(full);
                if (!st.isSymbolicLink()) {
                  cacheRelPaths.push(topCache);
                }
              } catch {
                // absent
              }
            }

            let udEntries: fs.Dirent[] = [];
            try {
              udEntries = await fs.promises.readdir(userDataDir, {
                withFileTypes: true,
              });
            } catch {
              // absent
            }
            for (const sub of udEntries) {
              if (!sub.isDirectory() || sub.isSymbolicLink()) continue;
              if (sub.name !== "Default" && !/^Profile \d+$/.test(sub.name)) {
                continue;
              }
              for (const cacheRel of CHROMIUM_PROFILE_CACHE_DIRS) {
                const full = path.join(
                  userDataDir,
                  sub.name,
                  ...cacheRel.split("/"),
                );
                try {
                  const st = await fs.promises.lstat(full);
                  if (!st.isSymbolicLink()) {
                    cacheRelPaths.push(`${sub.name}/${cacheRel}`);
                  }
                } catch {
                  // absent
                }
              }
            }

            for (const relCache of cacheRelPaths) {
              if (ctx.signal.aborted) break;
              const full = resolveAllowedBrowserCachePath(userDataDir, relCache);
              if (!full) continue;
              const bytes = await ctx.fs.size(full, ctx.signal);
              if (bytes === 0) continue;
              const id = `profile:${profileId}:${relCache}`;
              const label = `${profileId} / ${relCache}`;
              if (busy) {
                kept.push({
                  id,
                  label,
                  bytes,
                  reason: "in_use",
                  detail: deps.browser
                    ? "Browser profile is running or leased"
                    : "Browser service unavailable",
                });
              } else {
                items.push({ id, label, bytes });
              }
            }
          }

          // Report protected browser user data (downloads, screenshots, snapshots) without ever cleaning them.
          for (const protectedDir of ["downloads", "screenshots", "snapshots"] as const) {
            if (ctx.signal.aborted) break;
            const full = path.join(browserRoot, protectedDir);
            const bytes = await ctx.fs.size(full, ctx.signal);
            if (bytes > 0) {
              kept.push({
                id: `protected:${protectedDir}`,
                label: `browser/${protectedDir}`,
                bytes,
                reason: "protected",
                detail: "Reported for visibility; never cleaned",
              });
            }
          }

          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!itemId.startsWith("profile:")) {
            return { status: "skipped", reason: "protected" };
          }
          const rest = itemId.slice("profile:".length);
          const colonIdx = rest.indexOf(":");
          if (colonIdx <= 0) {
            return { status: "skipped", reason: "outside_root" };
          }
          const profileId = rest.slice(0, colonIdx);
          const relCache = rest.slice(colonIdx + 1);
          if (!isSafeSingleSegment(profileId)) {
            return { status: "skipped", reason: "outside_root" };
          }
          const userDataDir = path.join(
            browserProfilesRoot,
            profileId,
            "user-data",
          );
          const full = resolveAllowedBrowserCachePath(userDataDir, relCache);
          if (!full) {
            return { status: "skipped", reason: "protected" };
          }
          const checkProfileBusySync = (): StorageRemoveSkipped | undefined => {
            if (
              !deps.browser ||
              deps.browser.profiles.isProfileBusy(profileId)
            ) {
              return {
                status: "skipped",
                reason: "in_use",
                detail: deps.browser
                  ? "Browser profile is running or leased"
                  : "Browser service unavailable",
              };
            }
            return undefined;
          };
          const preSkip = checkProfileBusySync();
          if (preSkip) {
            return preSkip;
          }
          return ctx.fs.remove(full, {
            recheck: () => checkProfileBusySync(),
          });
        },
      },
      {
        id: "browser.engines",
        label: { en: "Old browser engines", zh: "旧版浏览器内核" },
        description: {
          en: "Remove unused managed Chrome for Testing versions. The engine version currently in use is always kept.",
          zh: "清理不再使用的旧版 Chrome for Testing 内核，当前使用中的版本始终保留。",
        },
        content: false,
        ageApplies: false,
        async scan(ctx) {
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];
          const activeVersions = resolveActiveBrowserEngineVersions();
          let entries: fs.Dirent[];
          try {
            entries = await fs.promises.readdir(browserChromeRoot, {
              withFileTypes: true,
            });
          } catch {
            return { items, kept };
          }
          for (const entry of entries) {
            if (ctx.signal.aborted) break;
            if (!entry.isDirectory()) continue;
            const full = path.join(browserChromeRoot, entry.name);
            const id = `engine:${entry.name}`;
            if (entry.isSymbolicLink()) {
              kept.push({ id, label: entry.name, bytes: 0, reason: "symlink" });
              continue;
            }
            const bytes = await ctx.fs.size(full, ctx.signal);
            if (activeVersions.has(entry.name)) {
              kept.push({
                id,
                label: entry.name,
                bytes,
                reason: "in_use",
                detail: "Current managed browser engine version",
              });
            } else {
              items.push({ id, label: entry.name, bytes });
            }
          }
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!itemId.startsWith("engine:")) {
            return { status: "skipped", reason: "outside_root" };
          }
          const version = itemId.slice("engine:".length);
          if (!isSafeSingleSegment(version)) {
            return { status: "skipped", reason: "outside_root" };
          }
          const checkEngineSync = (): StorageRemoveSkipped | undefined => {
            const activeVersions = resolveActiveBrowserEngineVersions();
            if (activeVersions.has(version)) {
              return {
                status: "skipped",
                reason: "in_use",
                detail: "Current managed browser engine version",
              };
            }
            return undefined;
          };
          const preSkip = checkEngineSync();
          if (preSkip) {
            return preSkip;
          }
          return ctx.fs.remove(path.join(browserChromeRoot, version), {
            recheck: () => checkEngineSync(),
          });
        },
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 6. Temporary Files
  // -------------------------------------------------------------------------
  const tmpArea: StorageArea = {
    id: "tmp",
    label: { en: "Temporary Files", zh: "临时文件" },
    roots: [tmpRoot],
    async usage(ctx) {
      return { bytes: await ctx.fs.size(tmpRoot, ctx.signal) };
    },
    categories: [
      {
        id: "tmp.files",
        label: { en: "Temporary files", zh: "临时文件" },
        description: {
          en: "Remove old temporary files and folders under tmp/. Recently modified files are kept.",
          zh: "清理 tmp/ 目录下的旧临时文件和目录，近期修改的文件会保留。",
        },
        content: false,
        ageApplies: true,
        minAgeMs: ONE_HOUR_MS,
        async scan(ctx) {
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];
          const effectiveAgeMs = Math.max(ctx.olderThanMs, ONE_HOUR_MS);
          let entries: fs.Dirent[];
          try {
            entries = await fs.promises.readdir(tmpRoot, {
              withFileTypes: true,
            });
          } catch {
            return { items, kept };
          }
          for (const entry of entries) {
            if (ctx.signal.aborted) break;
            const full = path.join(tmpRoot, entry.name);
            if (entry.isSymbolicLink()) {
              kept.push({
                id: entry.name,
                label: entry.name,
                bytes: 0,
                reason: "symlink",
              });
              continue;
            }
            if (entry.name === "bash-outputs" && entry.isDirectory()) {
              let sessionEntries: fs.Dirent[];
              try {
                sessionEntries = await fs.promises.readdir(full, {
                  withFileTypes: true,
                });
              } catch {
                continue;
              }
              for (const sub of sessionEntries) {
                if (ctx.signal.aborted) break;
                const subId = `bash-outputs/${sub.name}`;
                const subFull = path.join(full, sub.name);
                if (sub.isSymbolicLink()) {
                  kept.push({
                    id: subId,
                    label: subId,
                    bytes: 0,
                    reason: "symlink",
                  });
                  continue;
                }
                let subStat: fs.Stats;
                try {
                  subStat = await fs.promises.lstat(subFull);
                } catch {
                  continue;
                }
                if (subStat.isSymbolicLink()) {
                  kept.push({
                    id: subId,
                    label: subId,
                    bytes: 0,
                    reason: "symlink",
                  });
                  continue;
                }
                const maxMtimeMs = await measureTreeMaxMtimeMs(
                  subFull,
                  subStat,
                  ctx.now,
                  ctx.signal,
                );
                const bytes = await ctx.fs.size(subFull, ctx.signal);
                if (deps.sessions.hasPersistedOrLiveSession(sub.name)) {
                  kept.push({
                    id: subId,
                    label: subId,
                    bytes,
                    lastUsedAt: maxMtimeMs,
                    reason: "in_use",
                    detail: "Session still exists",
                  });
                } else if (ctx.now - maxMtimeMs >= effectiveAgeMs) {
                  items.push({
                    id: subId,
                    label: subId,
                    bytes,
                    lastUsedAt: maxMtimeMs,
                  });
                } else {
                  kept.push({
                    id: subId,
                    label: subId,
                    bytes,
                    lastUsedAt: maxMtimeMs,
                    reason: "too_recent",
                  });
                }
              }
              continue;
            }
            let st: fs.Stats;
            try {
              st = await fs.promises.lstat(full);
            } catch {
              continue;
            }
            const maxMtimeMs = await measureTreeMaxMtimeMs(
              full,
              st,
              ctx.now,
              ctx.signal,
            );
            const bytes = await ctx.fs.size(full, ctx.signal);
            if (ctx.now - maxMtimeMs >= effectiveAgeMs) {
              items.push({
                id: entry.name,
                label: entry.name,
                bytes,
                lastUsedAt: maxMtimeMs,
              });
            } else {
              kept.push({
                id: entry.name,
                label: entry.name,
                bytes,
                lastUsedAt: maxMtimeMs,
                reason: "too_recent",
              });
            }
          }
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (itemId === "bash-outputs") {
            return {
              status: "skipped",
              reason: "protected",
              detail: "bash-outputs must be cleaned per session",
            };
          }
          let full: string;
          let bashOutputSessionId: string | undefined;
          if (itemId.startsWith("bash-outputs/")) {
            const parts = itemId.split("/");
            if (
              parts.length !== 2 ||
              parts[0] !== "bash-outputs" ||
              !isSafeSingleSegment(parts[1]!)
            ) {
              return { status: "skipped", reason: "outside_root" };
            }
            bashOutputSessionId = parts[1]!;
            const containerPath = path.join(tmpRoot, "bash-outputs");
            try {
              const containerStat = await fs.promises.lstat(containerPath);
              if (containerStat.isSymbolicLink()) {
                return { status: "skipped", reason: "symlink" };
              }
            } catch (err) {
              if ((err as NodeJS.ErrnoException).code === "ENOENT") {
                return { status: "skipped", reason: "already_gone" };
              }
              throw err;
            }
            full = path.join(containerPath, bashOutputSessionId);
          } else {
            if (!isSafeSingleSegment(itemId)) {
              return { status: "skipped", reason: "outside_root" };
            }
            full = path.join(tmpRoot, itemId);
          }
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(full);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              return { status: "skipped", reason: "already_gone" };
            }
            throw err;
          }
          if (st.isSymbolicLink()) {
            return { status: "skipped", reason: "symlink" };
          }
          const maxMtimeMs = await measureTreeMaxMtimeMs(
            full,
            st,
            ctx.now,
            ctx.signal,
          );
          const effectiveAgeMs = Math.max(ctx.olderThanMs, ONE_HOUR_MS);
          if (ctx.now - maxMtimeMs < effectiveAgeMs) {
            return { status: "skipped", reason: "too_recent" };
          }
          if (
            bashOutputSessionId !== undefined &&
            deps.sessions.hasPersistedOrLiveSession(bashOutputSessionId)
          ) {
            return {
              status: "skipped",
              reason: "in_use",
              detail: "Session still exists",
            };
          }
          return ctx.fs.remove(full, {
            recheck: (info) => {
              if (
                bashOutputSessionId !== undefined &&
                deps.sessions.hasPersistedOrLiveSession(bashOutputSessionId)
              ) {
                return {
                  status: "skipped",
                  reason: "in_use",
                  detail: "Session still exists",
                };
              }
              if (info.measurementIncomplete) {
                return {
                  status: "skipped",
                  reason: "too_recent",
                  detail: "Could not verify file modification times",
                };
              }
              const latestMtime = info.maxMtimeMs ?? maxMtimeMs;
              if (ctx.now - latestMtime < effectiveAgeMs) {
                return { status: "skipped", reason: "too_recent" };
              }
              if (latestMtime > maxMtimeMs) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Modified before removal",
                };
              }
              if (!st.isDirectory() && info.measuredBytes !== st.size) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Modified before removal",
                };
              }
              return undefined;
            },
          });
        },
      },
    ],
  };

  // -------------------------------------------------------------------------
  // 7. Logs
  // -------------------------------------------------------------------------
  const logsArea: StorageArea = {
    id: "logs",
    label: { en: "Logs", zh: "日志" },
    roots: [logsRoot],
    async usage(ctx) {
      return { bytes: await ctx.fs.size(logsRoot, ctx.signal) };
    },
    categories: [
      {
        id: "logs.files",
        label: { en: "Old log files", zh: "旧日志文件" },
        description: {
          en: "Remove rotated or old log files under logs/. Log files currently being written are always kept.",
          zh: "清理 logs/ 目录下的历史日志文件，当前正在写入的日志文件始终保留。",
        },
        content: false,
        ageApplies: true,
        async scan(ctx) {
          const items: StorageItem[] = [];
          const kept: StorageKeptItem[] = [];
          const activePaths = deps.getActiveLogPaths();
          let entries: fs.Dirent[];
          try {
            entries = await fs.promises.readdir(logsRoot, {
              withFileTypes: true,
            });
          } catch {
            return { items, kept };
          }
          for (const entry of entries) {
            if (ctx.signal.aborted) break;
            const full = path.join(logsRoot, entry.name);
            if (entry.isSymbolicLink()) {
              kept.push({
                id: entry.name,
                label: entry.name,
                bytes: 0,
                reason: "symlink",
              });
              continue;
            }
            let st: fs.Stats;
            try {
              st = await fs.promises.lstat(full);
            } catch {
              continue;
            }
            const maxMtimeMs = await measureTreeMaxMtimeMs(
              full,
              st,
              ctx.now,
              ctx.signal,
            );
            const bytes = await ctx.fs.size(full, ctx.signal);
            if (isActiveLogFile(full, maxMtimeMs, ctx.now, activePaths)) {
              kept.push({
                id: entry.name,
                label: entry.name,
                bytes,
                lastUsedAt: maxMtimeMs,
                reason: "in_use",
                detail: "Log file is currently active",
              });
            } else if (ctx.now - maxMtimeMs < ctx.olderThanMs) {
              kept.push({
                id: entry.name,
                label: entry.name,
                bytes,
                lastUsedAt: maxMtimeMs,
                reason: "too_recent",
              });
            } else {
              items.push({
                id: entry.name,
                label: entry.name,
                bytes,
                lastUsedAt: maxMtimeMs,
              });
            }
          }
          return { items, kept };
        },
        async remove(itemId, ctx): Promise<StorageRemoveResult> {
          if (!isSafeSingleSegment(itemId)) {
            return { status: "skipped", reason: "outside_root" };
          }
          const full = path.join(logsRoot, itemId);
          let st: fs.Stats;
          try {
            st = await fs.promises.lstat(full);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") {
              return { status: "skipped", reason: "already_gone" };
            }
            throw err;
          }
          if (st.isSymbolicLink()) {
            return { status: "skipped", reason: "symlink" };
          }
          const maxMtimeMs = await measureTreeMaxMtimeMs(
            full,
            st,
            ctx.now,
            ctx.signal,
          );
          const activePaths = deps.getActiveLogPaths();
          if (isActiveLogFile(full, maxMtimeMs, ctx.now, activePaths)) {
            return {
              status: "skipped",
              reason: "in_use",
              detail: "Log file is currently active",
            };
          }
          if (ctx.now - maxMtimeMs < ctx.olderThanMs) {
            return { status: "skipped", reason: "too_recent" };
          }
          return ctx.fs.remove(full, {
            recheck: (info) => {
              const latestActivePaths = deps.getActiveLogPaths();
              if (info.measurementIncomplete) {
                return {
                  status: "skipped",
                  reason: "in_use",
                  detail: "Could not verify log file state",
                };
              }
              const latestMtime = info.maxMtimeMs ?? maxMtimeMs;
              if (isActiveLogFile(full, latestMtime, ctx.now, latestActivePaths)) {
                return {
                  status: "skipped",
                  reason: "in_use",
                  detail: "Log file is currently active",
                };
              }
              if (ctx.now - latestMtime < ctx.olderThanMs) {
                return { status: "skipped", reason: "too_recent" };
              }
              if (latestMtime > maxMtimeMs) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Log file was modified before removal",
                };
              }
              if (!st.isDirectory() && info.measuredBytes !== st.size) {
                return {
                  status: "skipped",
                  reason: "changed",
                  detail: "Log file was modified before removal",
                };
              }
              return undefined;
            },
          });
        },
      },
    ],
  };

  return {
    areas: [
      sessionsArea,
      worktreesArea,
      coreVersionsArea,
      runtimesInstallArea,
      browserArea,
      tmpArea,
      logsArea,
    ],
    accountedRoots: [
      ...sqliteFiles,
      worktreesRoot,
      coreDir,
      runtimesRoot,
      browserRoot,
      tmpRoot,
      logsRoot,
    ],
  };
}
