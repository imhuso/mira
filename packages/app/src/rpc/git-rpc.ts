
import { GIT_UPDATED_TOPIC } from "../git-service.ts";
import { augmentDiffWithSessionFiles } from "../session-file-changes.ts";
import { optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseOptionalPaths(p: Record<string, unknown>): string[] | undefined {
  const out: string[] = [];
  if (typeof p.path === "string" && p.path.trim().length > 0) {
    out.push(p.path.trim());
  }
  if (Array.isArray(p.paths)) {
    for (const item of p.paths) {
      if (typeof item !== "string") {
        throw new RpcParamError('Parameter "paths" must be an array of strings');
      }
      if (item.trim().length > 0) {
        out.push(item.trim());
      }
    }
  }
  return out.length > 0 ? out : undefined;
}

function parseInteger(
  p: Record<string, unknown>,
  key: string,
  min: number,
): number | undefined {
  const value = p[key];
  if (value === undefined) return undefined;
  if (typeof value !== "number" || !Number.isInteger(value) || value < min) {
    throw new RpcParamError(`Invalid "${key}": expected an integer >= ${min}`);
  }
  return value;
}

/** Accepts a boolean, its CLI string form, or null / "null" / "inherit" to clear the setting. */
function parseOptionalToggle(
  raw: unknown,
  name: string,
): boolean | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "null" || raw === "inherit") return null;
  if (raw === true || raw === "true") return true;
  if (raw === false || raw === "false") return false;
  throw new RpcParamError(`Parameter "${name}" must be a boolean or null`);
}

export function registerGitRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "git.worktree.list",
    domain: "git",
    action: "worktree.list",
    kind: "query",
    description: "List git worktrees associated with a repository",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory inside the repository",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["worktrees"],
      properties: {
        worktrees: { type: "array" },
      },
    },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      return ctx.sessions.listWorktreesWithStatus(cwd);
    },
  });

  ctx.commands.register({
    id: "git.worktree.prune",
    domain: "git",
    action: "worktree.prune",
    kind: "command",
    destructive: true,
    description:
      "Clean up safe orphan and archived Mira-managed git worktrees and prune stale git worktree metadata",
    inputSchema: {
      type: "object",
      properties: {
        dryRun: {
          type: "boolean",
          description:
            "Preview eligible worktrees and retain reasons without deleting (--dry-run)",
        },
        project: {
          type: "string",
          format: "local-path",
          description:
            "Limit cleanup to a specific repository or project directory (--project)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["dryRun", "scanned", "removed", "retained", "prunedRepos", "items"],
      properties: {
        dryRun: { type: "boolean" },
        scanned: { type: "number" },
        removed: { type: "number" },
        retained: { type: "number" },
        prunedRepos: { type: "array" },
        items: { type: "array" },
      },
    },
    handler: (p) => {
      const rawDryRun = p.dryRun !== undefined ? p.dryRun : p["dry-run"];
      const dryRun =
        rawDryRun === true ||
        (typeof rawDryRun === "string" &&
          (rawDryRun.trim().toLowerCase() === "true" ||
            rawDryRun.trim() === "1"));
      const project = optionalString(p, "project");
      return ctx.sessions.pruneWorktrees({
        dryRun,
        ...(project ? { project } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "git.worktree.create",
    domain: "git",
    action: "worktree.create",
    kind: "command",
    description: "Create an isolated git worktree without modifying the current checkout",
    positionalArgs: ["cwd", "branch"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory inside the repository",
        },
        branch: {
          type: "string",
          description: "Branch name for the new worktree (defaults to mira/<timestamp>)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["path", "branch"],
      properties: {
        path: { type: "string" },
        branch: { type: "string" },
      },
    },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      const branch =
        typeof p.branch === "string" && p.branch.trim().length > 0
          ? p.branch.trim()
          : undefined;
      const baseDir =
        typeof p.baseDir === "string" && p.baseDir.trim().length > 0
          ? p.baseDir.trim()
          : undefined;
      return ctx.git.worktreeCreate(cwd, branch, baseDir);
    },
  });

  ctx.commands.register({
    id: "git.worktree.config.get",
    domain: "git",
    action: "worktree.config.get",
    kind: "query",
    description:
      "Resolve effective worktree directory and project subdirectory for a workspace",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Project or repository directory path",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "repoRoot",
        "projectName",
        "baseDir",
        "projectWorktreeDir",
        "source",
        "globalDir",
        "defaultDir",
        "strictMainCheckout",
      ],
      properties: {
        repoRoot: { type: "string" },
        projectName: { type: "string" },
        baseDir: { type: "string" },
        projectWorktreeDir: { type: "string" },
        source: { type: "string", enum: ["default", "global", "project"] },
        projectOverride: { type: "string" },
        globalDir: { type: "string" },
        defaultDir: { type: "string" },
        strictMainCheckout: { type: "boolean" },
        defaultUseWorktree: { type: "boolean" },
        defaultUseWorktreeSource: {
          type: "string",
          enum: ["default", "global", "project"],
        },
        defaultUseWorktreeGlobal: { type: "boolean" },
        defaultUseWorktreeProjectOverride: { type: "boolean" },
        newSessionWorktree: { type: "boolean" },
      },
    },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      return ctx.git.getWorktreeConfig(cwd);
    },
  });

  ctx.commands.register({
    id: "git.worktree.config.set",
    domain: "git",
    action: "worktree.config.set",
    kind: "command",
    description:
      "Set or clear the project-level worktree base directory override, strict main-checkout protection and worktree defaults",
    positionalArgs: ["cwd", "worktreeDir"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Project or repository directory path",
        },
        worktreeDir: {
          type: "string",
          format: "local-path",
          description:
            "Custom project worktree base path (empty string resets to global default)",
        },
        strictMainCheckout: {
          type: "boolean",
          description:
            "Protect the main git checkout from direct non-isolated subagent writes (--strictMainCheckout)",
        },
        defaultUseWorktree: {
          type: "boolean",
          description:
            "Override whether new issue / work sessions use an isolated Git worktree by default for this project (pass null to inherit global)",
        },
        newSessionWorktree: {
          type: "boolean",
          description:
            "Whether new chats in this project start with worktree mode on (pass null to clear the remembered choice)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      if (
        p.worktreeDir !== undefined &&
        p.worktreeDir !== null &&
        typeof p.worktreeDir !== "string"
      ) {
        throw new RpcParamError(
          'Parameter "worktreeDir" must be a string or null',
        );
      }
      const rawStrict =
        p.strictMainCheckout !== undefined
          ? p.strictMainCheckout
          : p["strict-main-checkout"];
      if (
        rawStrict !== undefined &&
        rawStrict !== null &&
        typeof rawStrict !== "boolean"
      ) {
        throw new RpcParamError(
          'Parameter "strictMainCheckout" must be a boolean or null',
        );
      }
      const rawDefaultUseWorktree =
        p.defaultUseWorktree !== undefined
          ? p.defaultUseWorktree
          : p["default-use-worktree"];
      const parsedDefaultUseWorktree = parseOptionalToggle(
        rawDefaultUseWorktree,
        "defaultUseWorktree",
      );
      const parsedNewSessionWorktree = parseOptionalToggle(
        p.newSessionWorktree !== undefined
          ? p.newSessionWorktree
          : p["new-session-worktree"],
        "newSessionWorktree",
      );
      const hasWorktreeDir = "worktreeDir" in p;
      const hasStrict =
        "strictMainCheckout" in p || "strict-main-checkout" in p;
      const hasDefaultUseWorktree =
        "defaultUseWorktree" in p || "default-use-worktree" in p;
      if (
        !hasWorktreeDir &&
        !hasStrict &&
        !hasDefaultUseWorktree &&
        parsedNewSessionWorktree === undefined
      ) {
        return ctx.git.setProjectWorktreeDir(cwd, null);
      }
      return ctx.git.setProjectWorktreeConfig(cwd, {
        ...(hasWorktreeDir
          ? {
              worktreeDir:
                typeof p.worktreeDir === "string" ? p.worktreeDir : null,
            }
          : {}),
        ...(hasStrict
          ? {
              strictMainCheckout:
                typeof rawStrict === "boolean" ? rawStrict : null,
            }
          : {}),
        ...(hasDefaultUseWorktree
          ? {
              defaultUseWorktree: parsedDefaultUseWorktree,
            }
          : {}),
        ...(parsedNewSessionWorktree !== undefined
          ? { newSessionWorktree: parsedNewSessionWorktree }
          : {}),
      });
    },
  });

  ctx.commands.register({
    id: "git.diff",
    domain: "git",
    action: "diff",
    kind: "query",
    description: "Inspect working tree or staged git diff stats and unified patch",
    positionalArgs: ["cwd", "path"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory path",
        },
        path: {
          type: "string",
          description: "Optional relative file path to filter diff",
        },
        staged: {
          type: "boolean",
          description: "Inspect staged (--cached) changes only",
          default: false,
        },
        sessionId: {
          type: "string",
          description:
            "Optional session ID to include non-Git files modified by the session or its subagents (--session)",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["isRepo", "files", "patch"],
      properties: {
        isRepo: { type: "boolean" },
        files: { type: "array" },
        patch: { type: "string" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const filterPath =
        typeof p.path === "string" && p.path.trim().length > 0
          ? p.path.trim()
          : undefined;
      const staged = typeof p.staged === "boolean" ? p.staged : undefined;
      const sessionId =
        optionalString(p, "sessionId") ?? optionalString(p, "session");
      const base = await ctx.git.diff(cwd, {
        ...(filterPath ? { path: filterPath } : {}),
        ...(staged !== undefined ? { staged } : {}),
      });
      if (!sessionId) {
        return base;
      }
      return augmentDiffWithSessionFiles(ctx, cwd, base, {
        sessionId,
        ...(filterPath ? { path: filterPath } : {}),
        ...(staged !== undefined ? { staged } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "git.log",
    domain: "git",
    action: "log",
    kind: "query",
    description: "List commit history, newest first",
    positionalArgs: ["cwd"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory path",
        },
        ref: {
          type: "string",
          description: "Branch, tag or commit to start from (default HEAD)",
        },
        limit: {
          type: "integer",
          description: "Maximum commits to return (1-100)",
          default: 30,
        },
        skip: {
          type: "integer",
          description: "Commits to skip, for paging",
          default: 0,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["isRepo", "commits", "hasMore"],
      properties: {
        isRepo: { type: "boolean" },
        commits: { type: "array" },
        hasMore: { type: "boolean" },
      },
    },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      const ref = optionalString(p, "ref");
      const limit = parseInteger(p, "limit", 1) ?? 30;
      const skip = parseInteger(p, "skip", 0) ?? 0;
      return ctx.git.log(cwd, {
        ...(ref ? { ref } : {}),
        limit: Math.min(limit, 100),
        skip,
      });
    },
  });

  ctx.commands.register({
    id: "git.show",
    domain: "git",
    action: "show",
    kind: "query",
    description: "Show one commit: changed files, and the diff of one file with --path",
    positionalArgs: ["cwd", "hash", "path"],
    inputSchema: {
      type: "object",
      required: ["cwd", "hash"],
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Working directory path",
        },
        hash: { type: "string", description: "Commit hash (full or abbreviated)" },
        path: {
          type: "string",
          description: "Repository-root-relative file path whose diff to return",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["isRepo", "files", "patch"],
      properties: {
        isRepo: { type: "boolean" },
        commit: { type: "object" },
        files: { type: "array" },
        patch: { type: "string" },
      },
    },
    handler: (p) => {
      const cwd = requireString(p, "cwd");
      const hash = requireString(p, "hash");
      const filePath = optionalString(p, "path");
      return ctx.git.show(cwd, { hash, ...(filePath ? { path: filePath } : {}) });
    },
  });

  ctx.commands.register({
    id: "git.stage",
    domain: "git",
    action: "stage",
    kind: "command",
    description: "Stage one or more files (or all changes when no path is given)",
    positionalArgs: ["cwd", "path"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Working directory path" },
        path: { type: "string", description: "Optional relative file path to stage" },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of relative file paths to stage",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "status"],
      properties: {
        ok: { type: "boolean" },
        status: { type: "object" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const paths = parseOptionalPaths(p);
      const res = await ctx.git.stage(cwd, paths);
      ctx.kernel.events.emit(GIT_UPDATED_TOPIC, { cwd });
      return res;
    },
  });

  ctx.commands.register({
    id: "git.unstage",
    domain: "git",
    action: "unstage",
    kind: "command",
    description: "Unstage one or more files (or all staged changes when no path is given)",
    positionalArgs: ["cwd", "path"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Working directory path" },
        path: { type: "string", description: "Optional relative file path to unstage" },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Optional list of relative file paths to unstage",
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "status"],
      properties: {
        ok: { type: "boolean" },
        status: { type: "object" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const paths = parseOptionalPaths(p);
      const res = await ctx.git.unstage(cwd, paths);
      ctx.kernel.events.emit(GIT_UPDATED_TOPIC, { cwd });
      return res;
    },
  });

  ctx.commands.register({
    id: "git.discard",
    domain: "git",
    action: "discard",
    kind: "command",
    description: "Discard uncommitted changes for specified file paths (or --all)",
    positionalArgs: ["cwd", "path"],
    inputSchema: {
      type: "object",
      required: ["cwd"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Working directory path" },
        path: { type: "string", description: "Relative file path to discard" },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "List of relative file paths to discard",
        },
        all: {
          type: "boolean",
          description: "Discard all tracked and untracked working tree changes",
          default: false,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "status"],
      properties: {
        ok: { type: "boolean" },
        status: { type: "object" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const paths = parseOptionalPaths(p);
      const all = p.all === true;
      const res = await ctx.git.discard(cwd, {
        ...(paths ? { paths } : {}),
        ...(all ? { all: true } : {}),
      });
      ctx.kernel.events.emit(GIT_UPDATED_TOPIC, { cwd });
      return res;
    },
  });

  ctx.commands.register({
    id: "git.commit",
    domain: "git",
    action: "commit",
    kind: "command",
    description: "Create a git commit from staged changes (or stage all with --stageAll)",
    positionalArgs: ["cwd", "message"],
    inputSchema: {
      type: "object",
      required: ["cwd", "message"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Working directory path" },
        message: { type: "string", description: "Commit message" },
        stageAll: {
          type: "boolean",
          description: "Stage all changes before committing",
          default: false,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "commit", "message", "status"],
      properties: {
        ok: { type: "boolean" },
        commit: { type: "string" },
        message: { type: "string" },
        status: { type: "object" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const message = requireString(p, "message");
      const stageAll = p.stageAll === true;
      const res = await ctx.git.commit(cwd, { message, stageAll });
      ctx.kernel.events.emit(GIT_UPDATED_TOPIC, { cwd });
      return res;
    },
  });

  ctx.commands.register({
    id: "git.checkout",
    domain: "git",
    action: "checkout",
    kind: "command",
    description: "Switch to a local git branch (or create one with --create)",
    positionalArgs: ["cwd", "branch"],
    inputSchema: {
      type: "object",
      required: ["cwd", "branch"],
      properties: {
        cwd: { type: "string", format: "local-path", description: "Working directory path" },
        branch: { type: "string", description: "Target branch name" },
        create: {
          type: "boolean",
          description: "Create a new branch (-b)",
          default: false,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: ["ok", "branch", "status"],
      properties: {
        ok: { type: "boolean" },
        branch: { type: "string" },
        status: { type: "object" },
      },
    },
    handler: async (p) => {
      const cwd = requireString(p, "cwd");
      const branch = requireString(p, "branch");
      const create = p.create === true;
      const res = await ctx.git.checkout(cwd, { branch, create });
      ctx.kernel.events.emit(GIT_UPDATED_TOPIC, { cwd });
      return res;
    },
  });
}
