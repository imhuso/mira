import { execFile } from "node:child_process";
import * as path from "node:path";
import { promisify } from "node:util";
import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";

const execFileAsync = promisify(execFile);

export const CORE_AST_EDIT_TOOL_PROVIDER_ID = "mira.core.ast-edit";

/**
 * ast-grep language IDs accepted by `--lang` (canonical short IDs first; full
 * names such as `typescript` / `python` / `rust` are accepted aliases).
 */
const AST_GREP_LANGUAGE_IDS =
  "ts, tsx, js (jsx), py, rs, go, java, kt, swift, c, cpp, cs, css, html, json, yaml, bash, lua, php, rb, scala, sol, ex, hs, hcl, nix";

export const AST_EDIT_TOOL_DEFINITION: ToolDefinition = {
  name: "ast_edit",
  description:
    "Structural code search and rewrite using ast-grep (`sg`). Previews matches/rewrites by default (`apply: false`); pass `apply: true` to write changes to disk. For plain-text search use `grep`; for small literal changes use `edit`.",
  inputSchema: {
    type: "object",
    required: ["pattern"],
    properties: {
      pattern: {
        type: "string",
        description:
          "ast-grep structural pattern; must parse as a complete code fragment in the target language (e.g. `console.log($ARG)`, `function $NAME($$$ARGS) { $$$BODY }`).",
      },
      rewrite: {
        type: "string",
        description: "Optional replacement pattern (e.g. `logger.debug($ARG)`).",
      },
      lang: {
        type: "string",
        description: `ast-grep language ID: ${AST_GREP_LANGUAGE_IDS}. Full names (typescript, javascript, python, rust) are accepted aliases. \`ts\` does not cover .tsx files; use \`tsx\` for them. Omit to infer the language from each scanned file's extension.`,
      },
      path: {
        type: "string",
        description:
          "File or directory to scan, relative to cwd (defaults to cwd). A directory is searched recursively, honoring .gitignore; with `lang` only files of that language are scanned, otherwise each file's language is inferred from its extension. With `apply: true` every match under the directory is rewritten.",
      },
      apply: {
        type: "boolean",
        description: "Apply rewrites to files (default false: preview only).",
      },
    },
  },
  annotations: {
    title: "AST Edit",
    readOnlyHint: false,
  },
  toolClass: (input) => (input.apply === true ? "workspace-write" : "read-only"),
};

/** Structured failure / outcome code carried in `ToolResult.details.reason`. */
export type AstEditReason =
  | "binary_missing"
  | "invalid_lang"
  | "invalid_pattern"
  | "path_not_found"
  | "no_match"
  | "failed";

type AstEditFailureReason = Exclude<AstEditReason, "no_match">;

const AST_GREP_CANDIDATES = ["sg", "ast-grep"] as const;
const AST_GREP_PROBE_TIMEOUT_MS = 5_000;

let astGrepProbe:
  | { readonly pathEnv: string; readonly bin: Promise<string | null> }
  | undefined;

/**
 * Resolves the first `sg` / `ast-grep` on PATH that actually runs and reports
 * itself as ast-grep (`--version`), so broken wrappers and the unrelated
 * shadow-utils `sg` count as missing. Probed once per PATH value and cached.
 */
export function probeAstGrepBinary(): Promise<string | null> {
  const pathEnv = process.env.PATH ?? "";
  if (astGrepProbe?.pathEnv === pathEnv) return astGrepProbe.bin;
  const bin = (async (): Promise<string | null> => {
    for (const candidate of AST_GREP_CANDIDATES) {
      try {
        const { stdout } = await execFileAsync(candidate, ["--version"], {
          timeout: AST_GREP_PROBE_TIMEOUT_MS,
        });
        if (/ast-grep/i.test(stdout)) return candidate;
      } catch {
        // Not on PATH, not runnable, or not ast-grep: try the next candidate.
      }
    }
    return null;
  })();
  astGrepProbe = { pathEnv, bin };
  return bin;
}

interface AstGrepRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

async function runAstGrep(
  bin: string,
  args: string[],
  cwd: string,
  signal?: AbortSignal,
): Promise<AstGrepRun> {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
      signal,
    });
    return { stdout, stderr, exitCode: 0 };
  } catch (err: unknown) {
    if (!err || typeof err !== "object" || !("code" in err) || typeof err.code !== "number") {
      throw err;
    }
    const stdout = "stdout" in err && typeof err.stdout === "string" ? err.stdout : "";
    const stderr = "stderr" in err && typeof err.stderr === "string" ? err.stderr : "";
    return { stdout, stderr, exitCode: err.code };
  }
}

function classifyStderr(stderr: string): AstEditFailureReason {
  if (/--lang|not supported|unsupported lang|unknown lang/i.test(stderr)) {
    return "invalid_lang";
  }
  if (/pattern|ERROR node/i.test(stderr)) return "invalid_pattern";
  if (/not found|no such file/i.test(stderr)) return "path_not_found";
  return "failed";
}

const FALLBACK_HINT =
  "Alternative: locate the code with `grep` and change it with `edit`.";

function failure(reason: AstEditFailureReason, detail: string): ToolResult {
  const head: Record<AstEditFailureReason, string> = {
    binary_missing:
      'ast-grep ("sg" / "ast-grep") is not installed or not runnable on PATH. Install it (`brew install ast-grep`, `npm i -g @ast-grep/cli`, or `cargo install ast-grep`) to use ast_edit.',
    invalid_lang: `ast-grep rejected \`lang\`. Use one of: ${AST_GREP_LANGUAGE_IDS}; or omit \`lang\` to infer it from each file's extension.`,
    invalid_pattern:
      "the pattern is not valid code in the target language. Write it as a complete code fragment (e.g. `console.log($ARG)`) and set `lang` to match the scanned files.",
    path_not_found: "`path` does not exist; it is resolved relative to cwd.",
    failed: "ast-grep exited with an error.",
  };
  const trimmed = detail.trim().slice(0, 4_000);
  return {
    content: [
      {
        type: "text",
        text: `ast_edit failed (reason: ${reason}): ${head[reason]}\n${FALLBACK_HINT}${trimmed ? `\n\n${trimmed}` : ""}`,
      },
    ],
    isError: true,
    details: { reason },
  };
}

export async function executeAstEditTool(
  args: Readonly<Record<string, unknown>>,
  ctx?: ToolContext,
): Promise<ToolResult> {
  // ast-grep reads the project's sgconfig.yml, which can name native parser libraries to load.
  if (ctx?.metadata?.untrustedOrigin === true) {
    return {
      content: [{ type: "text", text: "ast_edit is not available in this session." }],
      isError: true,
    };
  }
  const pattern = typeof args.pattern === "string" ? args.pattern.trim() : "";
  if (!pattern) {
    return {
      content: [{ type: "text", text: 'Missing required parameter "pattern".' }],
      isError: true,
    };
  }

  const rewrite =
    typeof args.rewrite === "string" && args.rewrite.length > 0
      ? args.rewrite
      : undefined;
  const lang =
    typeof args.lang === "string" && args.lang.trim().length > 0
      ? args.lang.trim()
      : undefined;
  const targetPath =
    typeof args.path === "string" && args.path.trim().length > 0
      ? args.path.trim()
      : ".";
  const apply = args.apply === true && rewrite !== undefined;
  const cwd = ctx?.cwd ? path.resolve(ctx.cwd) : process.cwd();

  const sgArgs = ["run", "--pattern", pattern];
  if (rewrite) sgArgs.push("--rewrite", rewrite);
  if (lang) sgArgs.push("--lang", lang);
  sgArgs.push(apply ? "--update-all" : "--color=never");
  sgArgs.push(targetPath);

  const bin = await probeAstGrepBinary();
  if (!bin) return failure("binary_missing", "");

  let run: AstGrepRun;
  try {
    run = await runAstGrep(bin, sgArgs, cwd, ctx?.signal);
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      // Binary vanished since the probe: re-probe on the next list/call.
      astGrepProbe = undefined;
      return failure("binary_missing", "");
    }
    return failure("failed", err instanceof Error ? err.message : String(err));
  }

  const stdout = run.stdout.trim();
  const stderr = run.stderr.trim();
  if (run.exitCode > 1 || (run.exitCode === 1 && stderr)) {
    return failure(classifyStderr(stderr), stderr);
  }
  if (stdout) {
    const header = rewrite && !apply ? "AST rewrite preview (pass apply=true to apply):\n" : "";
    return { content: [{ type: "text", text: `${header}${stdout.slice(0, 50_000)}` }] };
  }
  if (stderr && classifyStderr(stderr) === "invalid_pattern") {
    return failure("invalid_pattern", stderr);
  }
  if (apply && run.exitCode === 0) {
    return {
      content: [{ type: "text", text: "Applied ast-grep rewrite (no remaining preview output)." }],
    };
  }
  return {
    content: [
      {
        type: "text",
        text: `No AST matches found under \`${targetPath}\`${lang ? ` for lang \`${lang}\`` : ""}. Check that \`lang\` matches the scanned files (\`ts\` does not cover .tsx) and that the pattern is a complete code fragment. For plain-text search use \`grep\`.`,
      },
    ],
    details: { reason: "no_match" satisfies AstEditReason },
  };
}

export function registerCoreAstEditTool(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  if (existing.some((p) => p.id === CORE_AST_EDIT_TOOL_PROVIDER_ID)) return;
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    {
      id: CORE_AST_EDIT_TOOL_PROVIDER_ID,
      // Not exposed to the model at all when ast-grep is unavailable.
      listTools: async () =>
        (await probeAstGrepBinary()) ? [AST_EDIT_TOOL_DEFINITION] : [],
      callTool: (call: ToolCall, ctx?: ToolContext) =>
        executeAstEditTool(call.arguments, ctx),
    },
    "core",
  );
}
