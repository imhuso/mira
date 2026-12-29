
import * as fs from "node:fs";
import * as path from "node:path";
import type { Store } from "@mira/store-api";
import { expandHomePath } from "../mira-config.ts";
import { readSessionAuthorizedFile } from "../session-file-changes.ts";
import { AppError } from "../session-service.ts";
import { optionalString, requireString, workspaceIdForPath } from "./params.ts";
import { RpcParamError, type RpcContext, type WorkspaceRecord } from "./types.ts";

function safeRealpath(targetPath: string): string {
  const resolved = path.resolve(expandHomePath(targetPath));
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isPathStrictlyInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return rel.length > 0 && !rel.startsWith("..") && !path.isAbsolute(rel);
}

interface ManagedWorktreesInfo {
  readonly repoRoot?: string;
  readonly projectWorktreeDir?: string;
  readonly worktreePaths: readonly string[];
  readonly hasProjectConfig: boolean;
}

async function listWorkspaceKvEntries(
  store: Store,
): Promise<readonly { readonly key: string; readonly value: WorkspaceRecord | undefined }[]> {
  if (store.kv.listEntries) {
    return store.kv.listEntries<WorkspaceRecord>("workspace:");
  }
  const keys = await store.kv.list("workspace:");
  const out: { key: string; value: WorkspaceRecord | undefined }[] = [];
  for (const k of keys) {
    out.push({ key: k, value: await store.kv.get<WorkspaceRecord>(k) });
  }
  return out;
}

async function resolveWorkspaceTargetPaths(
  ctx: RpcContext,
  target: string,
): Promise<{
  readonly resolvedTarget: string;
  readonly matchedPaths: Set<string>;
}> {
  const resolvedTarget = path.resolve(expandHomePath(target));
  const store = ctx.kernel.services.tryGet<Store>("store");
  const matchedPaths = new Set<string>();

  if (store) {
    const entries = await listWorkspaceKvEntries(store);
    for (const { key: k, value: item } of entries) {
      const itemPath =
        item && typeof item.path === "string"
          ? path.resolve(expandHomePath(item.path))
          : "";
      if (
        k === `workspace:${target}` ||
        item?.id === target ||
        (itemPath && itemPath === resolvedTarget)
      ) {
        if (itemPath) {
          matchedPaths.add(itemPath);
        }
      }
    }
  } else {
    for (const [k, item] of ctx.fallbackWorkspaces.entries()) {
      const itemPath = path.resolve(expandHomePath(item.path));
      if (k === target || item.id === target || itemPath === resolvedTarget) {
        matchedPaths.add(itemPath);
      }
    }
  }

  if (matchedPaths.size === 0) {
    matchedPaths.add(resolvedTarget);
  }
  return { resolvedTarget, matchedPaths };
}

async function inspectManagedWorktrees(
  ctx: RpcContext,
  workspacePath: string,
): Promise<ManagedWorktreesInfo> {
  const cfg = ctx.getConfigStore().read();
  let repoRoot: string | undefined;
  let projectWorktreeDir: string | undefined;
  const worktreePaths: string[] = [];

  try {
    const repoInfo = await ctx.git.resolveRepoRoot(workspacePath);
    if (repoInfo.isRepo) {
      repoRoot = repoInfo.repoRoot;
      const wtConfig = await ctx.git.getWorktreeConfig(repoRoot);
      projectWorktreeDir = wtConfig.projectWorktreeDir;
      const wtDirReal = safeRealpath(projectWorktreeDir);
      const repoRootReal = safeRealpath(repoRoot);

      const list = await ctx.git.worktreeList(repoRoot);
      for (const entry of list.worktrees) {
        if (entry.isMain) {
          continue;
        }
        const entryReal = safeRealpath(entry.path);
        if (entryReal === repoRootReal) {
          continue;
        }
        if (isPathStrictlyInside(wtDirReal, entryReal)) {
          worktreePaths.push(entry.path);
        }
      }
    }
  } catch {
    // Directory may not exist or not be a git repository; ignore worktree discovery errors.
  }

  const configKey = repoRoot ?? path.resolve(expandHomePath(workspacePath));
  const hasProjectConfig = Boolean(cfg.projects?.[configKey]);

  return {
    ...(repoRoot ? { repoRoot } : {}),
    ...(projectWorktreeDir ? { projectWorktreeDir } : {}),
    worktreePaths,
    hasProjectConfig,
  };
}

export function registerWorkspaceRpcCommands(ctx: RpcContext): void {
  // Each write rewrites the whole record, so overlapping ones would undo each other.
  let lastWrite: Promise<unknown> = Promise.resolve();
  const serialized =
    <T>(handler: (p: Record<string, unknown>) => Promise<T>) =>
    (p: Record<string, unknown>): Promise<T> => {
      const run = lastWrite.then(() => handler(p));
      lastWrite = run.catch(() => {});
      return run;
    };

  ctx.commands.register({
    id: "workspace.list",
    domain: "workspace",
    action: "list",
    kind: "query",
    description: "List registered workspace project directories",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.listWorkspaces(),
  });

  ctx.commands.register({
    id: "workspace.add",
    domain: "workspace",
    action: "add",
    kind: "command",
    description: "Register a workspace project directory in Core",
    positionalArgs: ["path", "name"],
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: { type: "string", format: "local-path", description: "Workspace directory path" },
        name: {
          type: "string",
          description: "Optional display name (defaults to directory basename)",
        },
      },
    },
    handler: serialized(async (p) => {
      const rawPath = requireString(p, "path").trim();
      const resolvedPath = path.resolve(expandHomePath(rawPath));
      const explicitName =
        typeof p.name === "string" && p.name.trim().length > 0
          ? p.name.trim()
          : undefined;
      const id = workspaceIdForPath(resolvedPath);
      const store = ctx.kernel.services.tryGet<Store>("store");

      let existing: WorkspaceRecord | undefined;
      if (store) {
        const entries = await listWorkspaceKvEntries(store);
        for (const { key: k, value: item } of entries) {
          if (item && typeof item.path === "string" && path.resolve(item.path) === resolvedPath) {
            existing = item;
            if (k !== `workspace:${id}`) {
              await store.kv.delete(k);
            }
          }
        }
      } else {
        for (const [k, item] of ctx.fallbackWorkspaces.entries()) {
          if (path.resolve(item.path) === resolvedPath) {
            existing = item;
            if (k !== id) {
              ctx.fallbackWorkspaces.delete(k);
            }
          }
        }
      }

      const entry: WorkspaceRecord = {
        id,
        name:
          explicitName ??
          existing?.name ??
          (path.basename(resolvedPath) || resolvedPath),
        path: resolvedPath,
        addedAt: existing?.addedAt ?? Date.now(),
        ...(existing?.pinned ? { pinned: true } : {}),
      };
      if (store) {
        await store.kv.set(`workspace:${id}`, entry);
      } else {
        ctx.fallbackWorkspaces.set(id, entry);
      }
      await ctx.emitWorkspacesUpdated();
      return entry;
    }),
  });

  ctx.commands.register({
    id: "workspace.rename",
    domain: "workspace",
    action: "rename",
    kind: "command",
    description: "Rename a registered workspace project directory by ID or path",
    positionalArgs: ["target", "name"],
    inputSchema: {
      type: "object",
      required: ["target", "name"],
      properties: {
        target: {
          type: "string",
          format: "local-path-or-id",
          description: "Workspace ID or directory path",
        },
        name: {
          type: "string",
          description: "New display name for the workspace",
        },
      },
    },
    handler: serialized(async (p) => {
      const target = requireString(p, "target").trim();
      const name = requireString(p, "name").trim();
      if (!name) {
        throw new RpcParamError('Missing or invalid string parameter "name"');
      }
      const resolvedTarget = path.resolve(expandHomePath(target));
      const store = ctx.kernel.services.tryGet<Store>("store");

      let matched: WorkspaceRecord | undefined;
      if (store) {
        const entries = await listWorkspaceKvEntries(store);
        for (const { key: k, value: item } of entries) {
          if (!item || typeof item.path !== "string") continue;
          const itemPath = path.resolve(item.path);
          if (
            k === `workspace:${target}` ||
            item.id === target ||
            itemPath === resolvedTarget
          ) {
            matched = { ...item, path: itemPath };
            const nextId = workspaceIdForPath(itemPath);
            if (k !== `workspace:${nextId}`) {
              await store.kv.delete(k);
            }
            break;
          }
        }
        if (!matched) {
          throw new AppError(
            "WORKSPACE_NOT_FOUND",
            -32004,
            `Workspace "${target}" not found`,
            { target },
          );
        }
        const updated: WorkspaceRecord = {
          id: workspaceIdForPath(matched.path),
          name,
          path: matched.path,
          addedAt: matched.addedAt,
          ...(matched.pinned ? { pinned: true } : {}),
        };
        await store.kv.set(`workspace:${updated.id}`, updated);
        await ctx.emitWorkspacesUpdated();
        return updated;
      }

      for (const [k, item] of ctx.fallbackWorkspaces.entries()) {
        const itemPath = path.resolve(item.path);
        if (k === target || item.id === target || itemPath === resolvedTarget) {
          matched = { ...item, path: itemPath };
          const nextId = workspaceIdForPath(itemPath);
          if (k !== nextId) {
            ctx.fallbackWorkspaces.delete(k);
          }
          break;
        }
      }
      if (!matched) {
        throw new AppError(
          "WORKSPACE_NOT_FOUND",
          -32004,
          `Workspace "${target}" not found`,
          { target },
        );
      }
      const updated: WorkspaceRecord = {
        id: workspaceIdForPath(matched.path),
        name,
        path: matched.path,
        addedAt: matched.addedAt,
        ...(matched.pinned ? { pinned: true } : {}),
      };
      ctx.fallbackWorkspaces.set(updated.id, updated);
      await ctx.emitWorkspacesUpdated();
      return updated;
    }),
  });

  ctx.commands.register({
    id: "workspace.pin",
    domain: "workspace",
    action: "pin",
    kind: "command",
    description: "Pin or unpin a registered workspace project directory by ID or path",
    positionalArgs: ["target"],
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          format: "local-path-or-id",
          description: "Workspace ID or directory path",
        },
        pinned: {
          type: "boolean",
          description: "Target pin state (omit to toggle current pin state)",
        },
      },
    },
    handler: serialized(async (p) => {
      const target = requireString(p, "target").trim();
      const explicitPinned =
        typeof p.pinned === "boolean" ? p.pinned : undefined;
      const resolvedTarget = path.resolve(expandHomePath(target));
      const store = ctx.kernel.services.tryGet<Store>("store");

      let matched: WorkspaceRecord | undefined;
      if (store) {
        const entries = await listWorkspaceKvEntries(store);
        for (const { key: k, value: item } of entries) {
          if (!item || typeof item.path !== "string") continue;
          const itemPath = path.resolve(item.path);
          if (
            k === `workspace:${target}` ||
            item.id === target ||
            itemPath === resolvedTarget
          ) {
            matched = { ...item, path: itemPath };
            const nextId = workspaceIdForPath(itemPath);
            if (k !== `workspace:${nextId}`) {
              await store.kv.delete(k);
            }
            break;
          }
        }
        if (!matched) {
          throw new AppError(
            "WORKSPACE_NOT_FOUND",
            -32004,
            `Workspace "${target}" not found`,
            { target },
          );
        }
        const nextPinned = explicitPinned ?? !matched.pinned;
        const updated: WorkspaceRecord = {
          id: workspaceIdForPath(matched.path),
          name: matched.name,
          path: matched.path,
          addedAt: matched.addedAt,
          ...(nextPinned ? { pinned: true } : {}),
        };
        await store.kv.set(`workspace:${updated.id}`, updated);
        await ctx.emitWorkspacesUpdated();
        return updated;
      }

      for (const [k, item] of ctx.fallbackWorkspaces.entries()) {
        const itemPath = path.resolve(item.path);
        if (k === target || item.id === target || itemPath === resolvedTarget) {
          matched = { ...item, path: itemPath };
          const nextId = workspaceIdForPath(itemPath);
          if (k !== nextId) {
            ctx.fallbackWorkspaces.delete(k);
          }
          break;
        }
      }
      if (!matched) {
        throw new AppError(
          "WORKSPACE_NOT_FOUND",
          -32004,
          `Workspace "${target}" not found`,
          { target },
        );
      }
      const nextPinned = explicitPinned ?? !matched.pinned;
      const updated: WorkspaceRecord = {
        id: workspaceIdForPath(matched.path),
        name: matched.name,
        path: matched.path,
        addedAt: matched.addedAt,
        ...(nextPinned ? { pinned: true } : {}),
      };
      ctx.fallbackWorkspaces.set(updated.id, updated);
      await ctx.emitWorkspacesUpdated();
      return updated;
    }),
  });

  ctx.commands.register({
    id: "workspace.cleanupPreview",
    domain: "workspace",
    action: "cleanupPreview",
    kind: "query",
    description:
      "Inspect Mira-managed data (sessions, schedules, worktrees, project config) that can be cleaned when removing a workspace",
    positionalArgs: ["target"],
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          format: "local-path-or-id",
          description: "Workspace ID or directory path",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "path",
        "sessionCount",
        "runningSessionCount",
        "scheduleCount",
        "worktreeCount",
        "worktreePaths",
        "hasProjectConfig",
      ],
      properties: {
        path: { type: "string" },
        sessionCount: { type: "integer" },
        runningSessionCount: { type: "integer" },
        scheduleCount: { type: "integer" },
        worktreeCount: { type: "integer" },
        worktreePaths: { type: "array", items: { type: "string" } },
        hasProjectConfig: { type: "boolean" },
      },
    },
    handler: async (p) => {
      const target = requireString(p, "target").trim();
      const { matchedPaths } = await resolveWorkspaceTargetPaths(ctx, target);
      const primaryPath = [...matchedPaths][0]!;

      const allSessions = ctx.sessions.listSessions({ includeArchived: true });
      let sessionCount = 0;
      let runningSessionCount = 0;
      for (const sess of allSessions) {
        const sessProjectPath = path.resolve(
          expandHomePath(sess.projectCwd ?? sess.cwd),
        );
        if (!matchedPaths.has(sessProjectPath)) {
          continue;
        }
        sessionCount++;
        if (sess.status === "running") {
          runningSessionCount++;
        }
      }

      const allAutomations = ctx.automations.list();
      let scheduleCount = 0;
      for (const auto of allAutomations) {
        if (auto.scope.kind !== "project") continue;
        const taskPath = path.resolve(expandHomePath(auto.scope.cwd));
        if (matchedPaths.has(taskPath)) {
          scheduleCount++;
        }
      }

      const worktreePathSet = new Set<string>();
      let hasProjectConfig = false;
      for (const wsPath of matchedPaths) {
        const wtInfo = await inspectManagedWorktrees(ctx, wsPath);
        for (const wtPath of wtInfo.worktreePaths) {
          worktreePathSet.add(wtPath);
        }
        if (wtInfo.hasProjectConfig) {
          hasProjectConfig = true;
        }
      }

      const worktreePaths = [...worktreePathSet];
      return {
        path: primaryPath,
        sessionCount,
        runningSessionCount,
        scheduleCount,
        worktreeCount: worktreePaths.length,
        worktreePaths,
        hasProjectConfig,
      };
    },
  });

  ctx.commands.register({
    id: "workspace.remove",
    domain: "workspace",
    action: "remove",
    kind: "command",
    description:
      "Remove a workspace project directory by ID or path (optionally aborting running sessions and cleaning Mira-managed data)",
    positionalArgs: ["target"],
    inputSchema: {
      type: "object",
      required: ["target"],
      properties: {
        target: {
          type: "string",
          format: "local-path-or-id",
          description: "Workspace ID or directory path",
        },
        abortRunning: {
          type: "boolean",
          description:
            "Abort running sessions belonging to this workspace (default: true)",
        },
        purgeSessions: {
          type: "boolean",
          description:
            "Permanently delete Mira sessions, search index, event logs, checkpoints, prompt history, and project worktree config for this workspace (default: false)",
        },
        removeWorktrees: {
          type: "boolean",
          description:
            "Remove Mira-managed git worktrees belonging to this workspace (default: false)",
        },
        removeSchedules: {
          type: "boolean",
          description:
            "Remove scheduled automation tasks bound to this workspace (default: false)",
        },
        purge: {
          type: "boolean",
          description:
            "Shorthand to enable purgeSessions, removeWorktrees, and removeSchedules together (default: false)",
        },
      },
    },
    handler: async (p) => {
      const target = requireString(p, "target").trim();
      const abortRunning = p.abortRunning !== false;
      const purgeAll = p.purge === true;
      const purgeSessions = purgeAll || p.purgeSessions === true;
      const removeWorktrees = purgeAll || p.removeWorktrees === true;
      const removeSchedules = purgeAll || p.removeSchedules === true;
      const resolvedTarget = path.resolve(expandHomePath(target));
      const store = ctx.kernel.services.tryGet<Store>("store");
      const matchedPaths = new Set<string>();
      let removed = false;

      if (store) {
        const entries = await listWorkspaceKvEntries(store);
        for (const { key: k, value: item } of entries) {
          const itemPath =
            item && typeof item.path === "string"
              ? path.resolve(expandHomePath(item.path))
              : "";
          if (
            k === `workspace:${target}` ||
            item?.id === target ||
            (itemPath && itemPath === resolvedTarget)
          ) {
            const ok = await store.kv.delete(k);
            removed = removed || ok;
            if (itemPath) {
              matchedPaths.add(itemPath);
            }
          }
        }
      } else {
        for (const [k, item] of [...ctx.fallbackWorkspaces.entries()]) {
          const itemPath = path.resolve(expandHomePath(item.path));
          if (k === target || item.id === target || itemPath === resolvedTarget) {
            ctx.fallbackWorkspaces.delete(k);
            removed = true;
            matchedPaths.add(itemPath);
          }
        }
      }

      if (matchedPaths.size === 0) {
        matchedPaths.add(resolvedTarget);
      }

      const abortedSessionIds: string[] = [];
      const matchingSessions = ctx.sessions
        .listSessions({ includeArchived: true })
        .filter((sess) => {
          const sessProjectPath = path.resolve(
            expandHomePath(sess.projectCwd ?? sess.cwd),
          );
          return matchedPaths.has(sessProjectPath);
        });

      if (abortRunning) {
        for (const sess of matchingSessions) {
          if (sess.status !== "running") {
            continue;
          }
          try {
            await ctx.sessions.abort(sess.id, {
              interruptedBy: { kind: "system", reason: "Project removed" },
            });
            abortedSessionIds.push(sess.id);
          } catch {
            // Ignore individual abort failures so workspace removal still completes.
          }
        }
      }

      let removedSchedules = 0;
      if (removeSchedules) {
        for (const auto of ctx.automations.list()) {
          if (auto.scope.kind !== "project") continue;
          const taskPath = path.resolve(expandHomePath(auto.scope.cwd));
          if (!matchedPaths.has(taskPath)) {
            continue;
          }
          try {
            const ok = await ctx.automations.remove(auto.id);
            if (ok) {
              removedSchedules++;
            }
          } catch {
            // Ignore individual automation removal errors.
          }
        }
      }

      const removedWorktreePaths: string[] = [];
      if (removeWorktrees) {
        for (const wsPath of matchedPaths) {
          const wtInfo = await inspectManagedWorktrees(ctx, wsPath);
          if (!wtInfo.repoRoot || wtInfo.worktreePaths.length === 0) {
            continue;
          }
          for (const wtPath of wtInfo.worktreePaths) {
            try {
              await ctx.git.worktreeRemove(wtInfo.repoRoot, wtPath);
              removedWorktreePaths.push(wtPath);
            } catch {
              // Ignore individual worktree removal failures.
            }
          }
          if (wtInfo.projectWorktreeDir) {
            try {
              if (
                fs.existsSync(wtInfo.projectWorktreeDir) &&
                fs.readdirSync(wtInfo.projectWorktreeDir).length === 0
              ) {
                fs.rmdirSync(wtInfo.projectWorktreeDir);
              }
            } catch {
              // Ignore empty-dir cleanup errors.
            }
          }
        }
      }

      let purgedSessions = 0;
      let clearedProjectConfig = false;
      if (purgeSessions) {
        for (const sess of matchingSessions) {
          try {
            await ctx.sessions.disposeSession(sess.id);
            purgedSessions++;
          } catch {
            // Continue cleaning remaining sessions.
          }
          if (store) {
            await store.events.deleteFromSeq(sess.id, 0).catch(() => {});
            await store.inbox
              ?.clear(sess.id, { includeDelivered: true })
              .catch(() => {});
            if (store.agents) {
              const childAgents = await store.agents
                .list({ parentSessionId: sess.id })
                .catch(() => []);
              for (const ag of childAgents) {
                await store.agents.delete(ag.id).catch(() => {});
              }
              const asChild = await store.agents
                .getByChildSessionId(sess.id)
                .catch(() => undefined);
              if (asChild) {
                await store.agents.delete(asChild.id).catch(() => {});
              }
            }
          }
        }

        if (store) {
          const repoRootsToClear = new Set<string>(matchedPaths);
          for (const wsPath of matchedPaths) {
            await store.promptHistory?.deleteByCwd?.(wsPath).catch(() => {});
            try {
              const repoInfo = await ctx.git.resolveRepoRoot(wsPath);
              if (repoInfo.isRepo) {
                repoRootsToClear.add(repoInfo.repoRoot);
              }
            } catch {
              // Ignore non-repo or missing directories.
            }
          }
          if (store.unattended) {
            for (const root of repoRootsToClear) {
              // Explicit user project removal purges all ledger entries for the removed repo.
              await store.unattended.clearLedgerForRepo(root, { force: true }).catch(() => {});
            }
            const states = await store.unattended.listStates().catch(() => []);
            for (const st of states) {
              if (st.repoRoot && repoRootsToClear.has(path.resolve(expandHomePath(st.repoRoot)))) {
                await store.unattended.deleteState(st.scope).catch(() => {});
              }
            }
          }
        }

        for (const wsPath of matchedPaths) {
          try {
            const wtInfo = await inspectManagedWorktrees(ctx, wsPath);
            if (wtInfo.hasProjectConfig) {
              await ctx.git.setProjectWorktreeDir(wsPath, null);
              clearedProjectConfig = true;
            }
          } catch {
            // Ignore config cleanup failures.
          }
        }
      }

      if (removed) {
        await ctx.emitWorkspacesUpdated();
      }
      return {
        ok: true,
        removed,
        abortedSessions: abortedSessionIds.length,
        abortedSessionIds,
        purgedSessions,
        removedSchedules,
        removedWorktrees: removedWorktreePaths.length,
        removedWorktreePaths,
        clearedProjectConfig,
      };
    },
  });

  ctx.commands.register({
    id: "workspace.files",
    domain: "workspace",
    action: "files",
    kind: "query",
    description:
      "List workspace relative file paths (respecting .gitignore when inside a git repository)",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path",
        },
        limit: {
          type: "number",
          description: "Maximum number of files to return (default 800, max 2000)",
        },
        query: {
          type: "string",
          description:
            "Optional filename or relative path suffix filter searched across the entire workspace before applying limit",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["files"],
      properties: {
        files: { type: "array", items: { type: "string" } },
      },
    },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      const limit =
        typeof p.limit === "number" && Number.isFinite(p.limit)
          ? p.limit
          : 800;
      const query =
        typeof p.query === "string" && p.query.trim().length > 0
          ? p.query.trim()
          : undefined;
      return ctx.git.listWorkspaceFiles(cwd, limit, query);
    },
  });

  ctx.commands.register({
    id: "workspace.readFile",
    domain: "workspace",
    action: "readFile",
    kind: "query",
    description:
      "Read UTF-8 text content of a relative file strictly confined within a workspace directory",
    positionalArgs: ["cwd", "path"],
    inputSchema: {
      type: "object",
      required: ["cwd", "path"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Workspace directory path",
        },
        path: {
          type: "string",
          description: "Relative file path inside the workspace",
        },
        resolve: {
          type: "boolean",
          description:
            "When true and the direct relative path does not exist, resolve by filename/suffix in the workspace index in a single RPC call",
        },
        sessionId: {
          type: "string",
          description:
            "Optional session ID authorizing reads/reconstruction of temporary or non-Git files modified by that session or its subagents (--session)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["exists", "totalLines", "content"],
      properties: {
        exists: { type: "boolean" },
        resolvedPath: { type: "string" },
        binary: { type: "boolean" },
        truncated: { type: "boolean" },
        reconstructed: { type: "boolean" },
        totalLines: { type: "integer" },
        content: { type: "string" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const relPath = requireString(p, "path");
      const resolve = p.resolve === true;
      const sessionId =
        optionalString(p, "sessionId") ?? optionalString(p, "session");
      let primaryError: unknown;
      let primaryResult: Awaited<ReturnType<typeof ctx.git.readWorkspaceFile>> | undefined;
      try {
        primaryResult = await ctx.git.readWorkspaceFile(
          cwd,
          relPath,
          resolve ? { resolve: true } : undefined,
        );
        if (primaryResult.exists || !sessionId) {
          return primaryResult;
        }
      } catch (err) {
        if (!sessionId) {
          throw err;
        }
        primaryError = err;
      }

      const sessionHit = await readSessionAuthorizedFile(ctx, cwd, relPath, {
        sessionId,
        ...(resolve ? { resolve: true } : {}),
      });
      if (sessionHit) {
        return sessionHit;
      }
      if (primaryError !== undefined) {
        throw primaryError;
      }
      return primaryResult ?? { exists: false, totalLines: 0, content: "" };
    },
  });

  ctx.commands.register({
    id: "workspace.openTargets",
    domain: "workspace",
    action: "openTargets",
    kind: "query",
    description:
      "List installed external applications (editors, terminals, file managers, git clients) and the effective default opener",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Bypass the short discovery cache and rescan installed applications",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["targets", "defaultAppId"],
      properties: {
        targets: { type: "array" },
        defaultAppId: { type: "string" },
        configuredAppId: { type: "string" },
      },
    },
    handler: (p) => ctx.openIn.listTargets({ refresh: p.refresh === true }),
  });

  ctx.commands.register({
    id: "workspace.open",
    domain: "workspace",
    action: "open",
    kind: "command",
    description:
      "Open a workspace, git worktree directory, or file in an external application (editor, terminal, file manager, or git client)",
    positionalArgs: ["path", "app"],
    inputSchema: {
      type: "object",
      required: ["path"],
      properties: {
        path: {
          type: "string",
          format: "local-path",
          description: "Target directory or file path (supports ~/ shorthand)",
        },
        app: {
          type: "string",
          description:
            "Target application ID (e.g. cursor, vscode, zed, ghostty, iterm2, terminal, finder, github-desktop); defaults to openIn.defaultApp",
        },
        line: {
          type: "integer",
          description: "Optional 1-based line number when opening a file in a supported editor",
        },
        reveal: {
          type: "boolean",
          description:
            "Reveal the target item in its parent folder when opening in a file manager",
        },
        setDefault: {
          type: "boolean",
          description:
            "Persist the chosen application as the preferred default opener (openIn.defaultApp)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "path", "appId", "label"],
      properties: {
        ok: { type: "boolean" },
        path: { type: "string" },
        appId: { type: "string" },
        label: { type: "string" },
      },
    },
    handler: async (p) => {
      const targetPath = requireString(p, "path");
      const appId = optionalString(p, "app") ?? optionalString(p, "appId");
      let line: number | undefined;
      if (p.line !== undefined && p.line !== null) {
        if (typeof p.line !== "number" || !Number.isInteger(p.line) || p.line < 1) {
          throw new RpcParamError('Parameter "line" must be an integer >= 1');
        }
        line = p.line;
      }
      const setDefault = p.setDefault === true;
      const res = await ctx.openIn.openPath({
        path: targetPath,
        ...(appId ? { appId } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(p.reveal === true ? { reveal: true } : {}),
        ...(setDefault ? { setDefault: true } : {}),
      });
      if (setDefault && appId) {
        ctx.kernel.events.emit("config.updated", {
          ok: true,
          key: "openIn.defaultApp",
          value: res.appId,
          defaultAppId: res.appId,
        });
      }
      return res;
    },
  });

  ctx.commands.register({
    id: "workspace.setDefaultOpenApp",
    domain: "workspace",
    action: "setDefaultOpenApp",
    kind: "command",
    destructive: true,
    description:
      "Set or reset the preferred default external application for opening workspaces and worktrees",
    positionalArgs: ["app"],
    inputSchema: {
      type: "object",
      properties: {
        app: {
          type: "string",
          description: "Application ID to set as default (omit or pass --reset to restore auto-detection)",
        },
        reset: {
          type: "boolean",
          description: "Clear explicit preference and restore automatic default selection",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "defaultAppId"],
      properties: {
        ok: { type: "boolean" },
        configuredAppId: { type: "string" },
        defaultAppId: { type: "string" },
      },
    },
    handler: (p) => {
      const rawApp =
        p.reset === true ? null : (optionalString(p, "app") ?? null);
      const updated = ctx.openIn.setDefaultAppId(rawApp);
      const payload = {
        ok: true,
        key: "openIn.defaultApp",
        value: updated.configuredAppId ?? null,
        defaultAppId: updated.defaultAppId,
      };
      ctx.kernel.events.emit("config.updated", payload);
      return {
        ok: true,
        ...(updated.configuredAppId
          ? { configuredAppId: updated.configuredAppId }
          : {}),
        defaultAppId: updated.defaultAppId,
      };
    },
  });
}
