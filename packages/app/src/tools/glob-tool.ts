import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Kernel } from "@mira/kernel";
import type { ToolContext, ToolDefinition, ToolResult } from "@mira/tool-api";
import { compilePathGlob } from "../path-glob.ts";
import {
  isGlobPatternConfinedForUntrusted,
  isReadPathConfinedToWorktree,
} from "../secretary/external-intake-guard.ts";

const execFileAsync = promisify(execFile);

export const DEFAULT_GLOB_LIMIT = 200;
const GLOB_TIMEOUT_MS = 60_000;

export const GLOB_TOOL_DEFINITION: ToolDefinition = {
  name: "glob",
  description:
    "Find files matching glob pattern(s). Supports `;`-separated patterns and `!pattern` exclusions, optional `hidden` and `gitignore` flags, sorted by modification time (newest first).",
  inputSchema: {
    type: "object",
    required: ["pattern"],
    properties: {
      pattern: {
        type: "string",
        description:
          "Glob pattern(s) separated by `;`. Prefix with `!` to exclude (e.g. `**/*.ts;!**/*.test.ts`).",
      },
      path: {
        type: "string",
        description: "Optional search root directory(ies) separated by `;` (defaults to workspace cwd).",
      },
      hidden: {
        type: "boolean",
        description: "Include dotfiles/hidden directories (default false).",
      },
      gitignore: {
        type: "boolean",
        description: "Respect .gitignore files (default true).",
      },
      limit: {
        type: "integer",
        description: `Maximum number of matching file paths to return (default ${DEFAULT_GLOB_LIMIT}).`,
      },
    },
  },
  annotations: {
    title: "Glob",
    readOnlyHint: true,
  },
  toolClass: "read-only",
};

function splitSemi(raw: string): string[] {
  return raw
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

function globToRegExp(glob: string): RegExp {
  return compilePathGlob(glob.replace(/\\/g, "/"), {
    mode: "exact",
    caseInsensitive: false,
  });
}

export async function executeGlobTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
  _kernel?: Kernel,
): Promise<ToolResult> {
  const rawPattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (!rawPattern) {
    return {
      content: [{ type: "text", text: 'Missing required parameter "pattern".' }],
      isError: true,
    };
  }

  const baseDir = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();
  const patterns = splitSemi(rawPattern);
  const rawPaths = typeof args.path === "string" ? splitSemi(args.path) : [];
  const searchPaths = rawPaths.length > 0 ? rawPaths : ["."];
  if (ctx?.metadata?.untrustedOrigin === true) {
    if (patterns.length === 0 || patterns.some((p) => !isGlobPatternConfinedForUntrusted(p))) {
      return {
        content: [{ type: "text", text: "Glob pattern escapes this session's worktree." }],
        isError: true,
      };
    }
    for (const sp of searchPaths) {
      const confined = isReadPathConfinedToWorktree(baseDir, sp);
      if (!confined.ok) {
        return {
          content: [{ type: "text", text: confined.reason }],
          isError: true,
        };
      }
    }
  }
  const hidden = args.hidden === true;
  const gitignore = args.gitignore !== false;
  const limit =
    typeof args.limit === "number" && Number.isFinite(args.limit) && args.limit > 0
      ? Math.floor(args.limit)
      : DEFAULT_GLOB_LIMIT;

  let files: string[];
  let sortedByRg = false;
  try {
    const rgArgs = ["--files", "--color=never", "--sortr=modified"];
    if (ctx?.metadata?.untrustedOrigin === true) rgArgs.push("--no-config");
    if (hidden) rgArgs.push("--hidden", "-g", "!.git/**");
    if (!gitignore) rgArgs.push("--no-ignore");
    for (const pat of patterns) {
      rgArgs.push("-g", pat);
    }
    rgArgs.push("--", ...searchPaths);

    const { stdout } = await execFileAsync("rg", rgArgs, {
      cwd: baseDir,
      maxBuffer: 16 * 1024 * 1024,
      signal: ctx?.signal,
      timeout: GLOB_TIMEOUT_MS,
    });
    files = stdout
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((l) => l.trim().replace(/^\.\//, ""))
      .filter((l) => l.length > 0);
    sortedByRg = true;
  } catch (err: unknown) {
    const e = err as { code?: number | string; killed?: boolean };
    if (e.killed && !ctx?.signal?.aborted && typeof e.code !== "string") {
      return {
        content: [
          {
            type: "text",
            text: `glob stopped after ${GLOB_TIMEOUT_MS / 1000}s: the search root is too large. Pass a narrower \`path\`.`,
          },
        ],
        isError: true,
      };
    }
    if (e.code === 1) {
      return { content: [{ type: "text", text: "No files matched." }] };
    }
    if (e.code === "ENOENT") {
      files = fallbackJsGlob(baseDir, searchPaths, patterns, hidden);
    } else {
      return {
        content: [
          {
            type: "text",
            text: `glob failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
        isError: true,
      };
    }
  }

  if (files.length === 0) {
    return { content: [{ type: "text", text: "No files matched." }] };
  }

  let ordered: string[];
  if (sortedByRg) {
    ordered = files;
  } else {
    // Fallback JS glob: sort by mtime descending (newest first)
    const withMtime = files.map((rel) => {
      const abs = path.resolve(baseDir, rel);
      let mtimeMs = 0;
      try {
        mtimeMs = fs.statSync(abs).mtimeMs;
      } catch {
        mtimeMs = 0;
      }
      return { rel: rel.replace(/^\.\//, ""), mtimeMs };
    });
    withMtime.sort((a, b) => b.mtimeMs - a.mtimeMs || a.rel.localeCompare(b.rel));
    ordered = withMtime.map((x) => x.rel);
  }

  const truncated = ordered.length > limit;
  const shown = truncated ? ordered.slice(0, limit) : ordered;
  if (truncated) {
    shown.push(`... (${ordered.length - limit} more files omitted)`);
  }

  return { content: [{ type: "text", text: shown.join("\n") }] };
}

function fallbackJsGlob(
  baseDir: string,
  searchPaths: readonly string[],
  patterns: readonly string[],
  hidden: boolean,
): string[] {
  const includes = patterns
    .filter((p) => !p.startsWith("!"))
    .map((p) => globToRegExp(p));
  const excludes = patterns
    .filter((p) => p.startsWith("!"))
    .map((p) => globToRegExp(p.slice(1)));

  const results: string[] = [];
  const walk = (dir: string) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === ".git" || entry.name === "node_modules") continue;
      if (!hidden && entry.name.startsWith(".")) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(baseDir, full).replace(/\\/g, "/");
        const matched =
          includes.length === 0 ||
          includes.some((re) => re.test(rel) || re.test(entry.name));
        const excluded = excludes.some((re) => re.test(rel) || re.test(entry.name));
        if (matched && !excluded) {
          results.push(rel);
        }
      }
    }
  };

  for (const p of searchPaths) {
    walk(path.resolve(baseDir, p));
  }
  return results;
}
