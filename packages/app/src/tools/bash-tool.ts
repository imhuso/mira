import { spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import { GITHUB_APP_SERVICE_NAME, type GithubAppService } from "../github-app-service.ts";
import {
  HEAVY_SLOT_TOKEN_ENV_VAR,
  HEAVY_TASKS_SERVICE_NAME,
  type HeavyTaskLease,
  type HeavyTaskService,
} from "../heavy-task-service.ts";
import {
  splitShellCommandSegments,
  tokenizeShellSegment,
  unwrapCommandTokens,
} from "../shell-segments.ts";
import { resolvePowerShell, shellDialect, shellInvocation } from "../shell.ts";
import {
  TOOL_EXTENSION_POINT,
  type HeavyTaskWaitInfo,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProgressStep,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import {
  STATUS_CONTRIBUTION_POINT,
  type StatusItem,
  type StatusItemContributor,
} from "@mira/ui-api";
import {
  RTK_SERVICE_NAME,
  RtkService,
} from "./rtk-service.ts";
import { defaultOutputSpillStore } from "./spill-store.ts";
import { killProcessGroup } from "../process-tree.ts";
import { SANDBOX_SERVICE_NAME, SandboxService } from "../sandbox-service.ts";

export const CORE_BASH_TOOL_PROVIDER_ID = "mira.core.bash";
export const BASH_JOBS_CHANGED_TOPIC = "bash.jobs.changed";
export const BASH_STATUS_ITEM_ID = "bash.jobs";
export const DEFAULT_BASH_TIMEOUT_SEC = 30;
export const MAX_BASH_TIMEOUT_SEC = 600;
export const MAX_BACKGROUND_JOB_MS = 30 * 60_000;
export const LONG_FOREGROUND_BASH_HINT_SEC = 60;
const BROAD_SCAN_MAX_SAFE_DEPTH = 2;
const MAX_JOB_LOG_CHARS = 200_000;
export const MAX_BASH_INLINE_OUTPUT_CHARS = 16_384;
export const BASH_INLINE_HEAD_CHARS = 4_096;
export const BASH_INLINE_TAIL_CHARS = 12_288;
const MAX_SPILL_FILES_PER_SESSION = 64;

function isExistingDirectory(dir: string | undefined): boolean {
  if (!dir) return false;
  try {
    return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

function nearestExistingDirectory(dir: string): string | undefined {
  let current = path.resolve(dir);
  for (;;) {
    if (isExistingDirectory(current)) return current;
    const parent = path.dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

function resolveBashSpillRoot(customDir?: string): string {
  if (customDir && customDir.trim().length > 0) {
    return customDir;
  }
  const miraHome = process.env.MIRA_HOME?.trim()
    ? process.env.MIRA_HOME.trim()
    : path.join(os.homedir(), ".mira");
  return path.join(miraHome, "tmp", "bash-outputs");
}

function sanitizePathSegment(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 80);
  return cleaned || "default";
}

function pruneOldSpillFiles(dir: string): void {
  try {
    const entries = fs
      .readdirSync(dir)
      .filter((name) => name.endsWith(".log"))
      .map((name) => {
        const full = path.join(dir, name);
        const stat = fs.statSync(full);
        return { full, mtimeMs: stat.mtimeMs };
      });
    if (entries.length <= MAX_SPILL_FILES_PER_SESSION) {
      return;
    }
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    const toRemove = entries.length - MAX_SPILL_FILES_PER_SESSION;
    for (let i = 0; i < toRemove; i++) {
      try {
        fs.unlinkSync(entries[i]!.full);
      } catch {
        // ignore best-effort cleanup failure
      }
    }
  } catch {
    // ignore best-effort cleanup failure
  }
}

/**
 * Keeps inline bash tool outputs bounded for LLM context efficiency while
 * spilling the full output to a local temp file so the model can inspect
 * arbitrary sections on demand via `read` or `grep`.
 */
export function formatBashInlineOutput(
  output: string,
  options: {
    readonly sessionId: string;
    readonly jobId: string;
    readonly spillDir?: string;
    readonly maxChars?: number;
    readonly headChars?: number;
    readonly tailChars?: number;
  },
): {
  readonly text: string;
  readonly truncated: boolean;
  readonly spillPath?: string;
} {
  const maxChars = options.maxChars ?? MAX_BASH_INLINE_OUTPUT_CHARS;
  if (output.length <= maxChars) {
    return { text: output, truncated: false };
  }

  const headBudget = Math.min(
    options.headChars ?? BASH_INLINE_HEAD_CHARS,
    Math.floor(maxChars * 0.4),
  );
  const tailBudget = Math.min(
    options.tailChars ?? BASH_INLINE_TAIL_CHARS,
    Math.max(512, maxChars - headBudget),
  );

  // Snap to newline boundaries when reasonable to keep lines intact.
  let headEnd = headBudget;
  const headNl = output.lastIndexOf("\n", headBudget);
  if (headNl > Math.floor(headBudget * 0.5)) {
    headEnd = headNl;
  }

  let tailStart = Math.max(headEnd, output.length - tailBudget);
  const tailNl = output.indexOf("\n", tailStart);
  if (tailNl !== -1 && tailNl < output.length - Math.floor(tailBudget * 0.5)) {
    tailStart = tailNl + 1;
  }

  const head = output.slice(0, headEnd).trimEnd();
  const tail = output.slice(tailStart).trimStart();
  const omittedChars = Math.max(0, tailStart - headEnd);
  const omittedLines = output.slice(headEnd, tailStart).split("\n").length - 1;
  const totalLines = output.split("\n").length;

  let spillPath: string | undefined;
  try {
    const dir = path.join(
      resolveBashSpillRoot(options.spillDir),
      sanitizePathSegment(options.sessionId),
    );
    fs.mkdirSync(dir, { recursive: true });
    const filePath = path.join(dir, `${sanitizePathSegment(options.jobId)}.log`);
    fs.writeFileSync(filePath, output, "utf8");
    spillPath = filePath;
    defaultOutputSpillStore.registerSpill({
      id: sanitizePathSegment(options.jobId),
      label: `bash (${options.jobId})`,
      text: output,
      sessionId: options.sessionId,
      existingFilePath: filePath,
    });
    pruneOldSpillFiles(dir);
  } catch {
    // Best-effort spill; still return bounded head+tail preview.
  }

  const sizeKb = (Buffer.byteLength(output, "utf8") / 1024).toFixed(1);
  const dividerLines = [
    `... [output truncated: omitted ${omittedChars.toLocaleString("en-US")} chars${omittedLines > 0 ? ` (~${omittedLines} lines)` : ""} of ${output.length.toLocaleString("en-US")} chars / ${totalLines} lines (${sizeKb} KB)] ...`,
    ...(spillPath
      ? [
          `[full output saved to ${spillPath} (also addressable as proc://spill/${sanitizePathSegment(options.jobId)}) — use read("proc://spill/${sanitizePathSegment(options.jobId)}:100-200") or grep to inspect omitted sections]`,
        ]
      : []),
  ];

  const text = `${head}\n\n${dividerLines.join("\n")}\n\n${tail}`;
  return {
    text,
    truncated: true,
    ...(spillPath ? { spillPath } : {}),
  };
}

export type BashJobKind = "job" | "service";
export type BashJobStatus = "queued" | "running" | "ready" | "done" | "error" | "killed";

export interface BashJobSnapshot {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: BashJobKind;
  readonly name?: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: BashJobStatus;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly ready?: boolean;
  readonly notifyPattern?: string;
  readonly maxDurationMs?: number;
  readonly expiresAt?: number;
  readonly heavyWait?: HeavyTaskWaitInfo;
  readonly outputTail: string;
}

interface InternalBashJob {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: BashJobKind;
  readonly name?: string;
  readonly command: string;
  readonly cwd: string;
  startedAt: number;
  readonly notifyRegex?: RegExp;
  readonly notifyPattern?: string;
  readonly readySpec?: string | number;
  proc?: ChildProcess;
  status: BashJobStatus;
  exitCode?: number | null;
  endedAt?: number;
  ready: boolean;
  output: string;
  notifiedMatches: number;
  promotedToBackground: boolean;
  backgroundTimeoutTimer?: ReturnType<typeof setTimeout>;
  backgroundDeadlineAt?: number;
  heavyWait?: HeavyTaskWaitInfo;
  heavyLease?: HeavyTaskLease;
  waitAbortController?: AbortController;
  releaseHeavyLease?: () => void;
}

export type BashJobNotificationHandler = (event: {
  readonly sessionId: string;
  readonly job: BashJobSnapshot;
  readonly reason: "completed" | "notify";
  readonly matchedLine?: string;
}) => void;

export const BASH_TOOL_DEFINITION: ToolDefinition = {
  name: "bash",
  description:
    "Run shell commands with auto-background promotion on timeout (non-service background jobs expire after 30 minutes), async jobs (`bg_N`), regex output notifications (`notify`), and managed services (`name` + `ready` regex/port). Scope recursive searches to the workspace or specific subdirectories—unbounded scans of `/`, `~`, `$HOME`, or `~/Library` are blocked to avoid hangs and OS privacy prompts (use `glob`/`grep`, add `-maxdepth 2`, or use `mdfind` on macOS). Avoid blocking the foreground with unbounded follow commands like `tail -f` (use `tail -n`, `timeout`, or `async: true` + `notify`), and prefer `async: true` for long-running commands.",
  inputSchema: {
    type: "object",
    properties: {
      command: { type: "string" },
      timeout: {
        type: "number",
        description: `Timeout in seconds (default ${DEFAULT_BASH_TIMEOUT_SEC}, max ${MAX_BASH_TIMEOUT_SEC}).`,
      },
      async: { type: "boolean", description: "Run immediately in background." },
      notify: { type: "string", description: "Regex triggering background notification." },
      name: { type: "string", description: "Managed service name." },
      ready: {
        type: ["string", "number"],
        description: "Service readiness log regex or TCP port.",
      },
      readyTimeout: { type: "number" },
      action: { type: "string", enum: ["run", "list", "logs", "stop", "restart"] },
      jobId: { type: "string", description: "Job ID (bg_1) or service name." },
    },
  },
  annotations: {
    title: "Bash",
    readOnlyHint: false,
  },
  toolClass: "exec",
};

/** What the model is told: on Windows the same `bash` tool runs PowerShell. */
function bashToolDefinition(): ToolDefinition {
  if (shellDialect() === "posix") return BASH_TOOL_DEFINITION;
  const { label, legacy } = resolvePowerShell();
  return {
    ...BASH_TOOL_DEFINITION,
    description: `Run ${label} commands (this tool is named \`bash\`, but the host is Windows: write PowerShell, not Bash syntax). ${
      legacy
        ? "`&&` and `||` are not available; use `;` with `if ($?) { ... }`."
        : "`&&` and `||` are available."
    } Use \`$env:NAME\` for environment variables. Supports auto-background promotion on timeout, async jobs (\`bg_N\`), \`notify\`, and managed services (\`name\` + \`ready\`). Keep searches inside the workspace and avoid unbounded follow commands in the foreground.`,
    annotations: { ...BASH_TOOL_DEFINITION.annotations, title: "PowerShell" },
  };
}

const HAS_BASH = process.platform !== "win32" && fs.existsSync("/bin/bash");

interface MutableBashLineStep {
  readonly id: string;
  readonly lineNo: number;
  readonly label: string;
  readonly depth: number;
  status: ToolProgressStep["status"];
  elapsedMs?: number;
}

interface BashLinePlan {
  readonly script: string;
  readonly steps: MutableBashLineStep[];
}

/**
 * Safely splits a single-line chained command (`cmd1 && cmd2 && cmd3` or `cmd1 ; cmd2`)
 * at top-level `&&` / `;` operators (outside quotes, escapes, subshells, and brace groups),
 * inserting a newline after each separator so `/bin/bash` assigns distinct `$LINENO` values
 * while preserving 100% identical short-circuit and exit-code semantics.
 */
function rewriteChainedSingleLine(command: string): string | null {
  if (command.includes("\n")) return null;
  const segments: Array<{ readonly text: string; readonly sep: "&&" | ";" | "" }> = [];
  let quote: "'" | '"' | "`" | null = null;
  let parenDepth = 0;
  let braceDepth = 0;
  let start = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (ch === "\\") {
      i++;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (quote === "`") {
      if (ch === "`") quote = null;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parenDepth++;
      continue;
    }
    if (ch === ")" && parenDepth > 0) {
      parenDepth--;
      continue;
    }
    if (ch === "{") {
      braceDepth++;
      continue;
    }
    if (ch === "}" && braceDepth > 0) {
      braceDepth--;
      continue;
    }
    if (parenDepth === 0 && braceDepth === 0) {
      if (ch === "&" && command[i + 1] === "&") {
        const seg = command.slice(start, i).trim();
        if (seg) segments.push({ text: seg, sep: "&&" });
        i++;
        start = i + 1;
        continue;
      }
      if (ch === ";" && command[i + 1] !== ";") {
        const seg = command.slice(start, i).trim();
        if (seg) segments.push({ text: seg, sep: ";" });
        start = i + 1;
      }
    }
  }

  const tail = command.slice(start).trim();
  if (tail) {
    segments.push({ text: tail, sep: "" });
  }
  if (segments.length < 2) {
    return null;
  }
  return segments
    .map((s, idx) =>
      idx < segments.length - 1 ? `${s.text} ${s.sep}` : s.text,
    )
    .join("\n");
}

/**
 * Splits a multi-line or single-line chained bash script into trackable executable line steps
 * (skipping blank lines, comments, and heredoc body lines). Returns null for simple single-line commands.
 */
function buildBashLinePlan(command: string): BashLinePlan | null {
  if (!HAS_BASH) {
    return null;
  }
  const effectiveScript = command.includes("\n")
    ? command
    : rewriteChainedSingleLine(command);
  if (!effectiveScript) {
    return null;
  }

  const rawLines = effectiveScript.split(/\r?\n/);
  const steps: MutableBashLineStep[] = [];
  let heredocDelim: string | null = null;

  for (let i = 0; i < rawLines.length; i++) {
    const raw = rawLines[i]!;
    const trimmed = raw.trim();
    if (heredocDelim !== null) {
      if (trimmed === heredocDelim) {
        heredocDelim = null;
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const leadingSpaces = raw.length - raw.trimStart().length;
    const depth = Math.min(4, Math.floor(leadingSpaces / 2));
    // Display cleanly without trailing `&&` or `;` connector noise from chained rewrite
    const rawLabel = !command.includes("\n")
      ? trimmed.replace(/\s*(?:&&|;)\s*$/, "")
      : trimmed;
    const displayLabel = rawLabel.replace(/^rtk\s+/, "");
    steps.push({
      id: `l${i + 1}`,
      lineNo: i + 1,
      label: displayLabel,
      depth,
      status: "pending",
    });

    // Detect simple heredoc opener (<<EOF, <<'EOF', <<"EOF", <<-EOF) so body lines aren't listed as steps
    const hdMatch = /<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/.exec(trimmed);
    if (hdMatch?.[1]) {
      heredocDelim = hdMatch[1];
    }
  }

  return steps.length >= 2 ? { script: effectiveScript, steps } : null;
}

function snapshotBashSteps(steps: readonly MutableBashLineStep[]): ToolProgressStep[] {
  return steps.map((s) => ({
    id: s.id,
    label: s.label,
    status: s.status,
    depth: s.depth,
    ...(s.elapsedMs !== undefined ? { elapsedMs: s.elapsedMs } : {}),
  }));
}

function findStepIndexForLine(
  steps: readonly MutableBashLineStep[],
  lineNo: number,
): number {
  let best = -1;
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i]!;
    if (s.lineNo === lineNo) return i;
    if (s.lineNo < lineNo) best = i;
    else break;
  }
  return best;
}

function probeTcpPort(port: number, timeoutMs = 400): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: "127.0.0.1", port });
    let settled = false;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

/**
 * Detects unbounded follow commands (such as `tail -f`, `tail -F`, `tail --follow`,
 * or `tail -f ... | grep ...`) in a shell command string while ignoring quoted
 * literals, comments, and `timeout`-bounded invocations.
 */
export function detectUnboundedFollowCommand(
  command: string,
  options: { readonly includeTimeoutWrapped?: boolean } = {},
): string | null {
  for (const segment of splitShellCommandSegments(command)) {
    const rawTokens = tokenizeShellSegment(segment.text);
    const { tokens, hasTimeoutWrapper } = unwrapCommandTokens(rawTokens);
    if ((hasTimeoutWrapper && !options.includeTimeoutWrapped) || tokens.length === 0) continue;
    const cmd = path.basename(tokens[0]!);
    if (cmd !== "tail") continue;
    for (let i = 1; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok === "--") break;
      if (tok === "--follow" || tok.startsWith("--follow=")) {
        return "tail -f";
      }
      if (/^-[a-zA-Z0-9]*[fF][a-zA-Z0-9]*$/.test(tok)) {
        return "tail -f";
      }
    }
  }
  return null;
}

export interface BroadFilesystemScanMatch {
  readonly tool: string;
  readonly target: string;
}

function normalizeHomePath(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed === "/") return "/";
  return trimmed.replace(/\/+$/, "");
}

function normalizeScanTarget(raw: string): string {
  let target = raw.trim().replace(/\\/g, "/");
  if (!target) return "";
  // Strip trailing glob suffixes such as `/*`, `/**/*`, or trailing slashes.
  target = target.replace(/(?:\/\*\*?)+$/g, "");
  target = target.replace(/\/+$/, "");
  return target || "/";
}

function resolveCandidateScanPath(
  rawTarget: string,
  homeDir: string,
  currentCwd: string,
): string {
  const cleaned = normalizeScanTarget(rawTarget);
  if (!cleaned) return "";
  if (cleaned === "~") return homeDir;
  if (cleaned.startsWith("~/")) {
    return normalizeHomePath(path.posix.join(homeDir, cleaned.slice(2)));
  }
  if (cleaned === "$HOME" || cleaned === "${HOME}") return homeDir;
  if (cleaned.startsWith("$HOME/")) {
    return normalizeHomePath(path.posix.join(homeDir, cleaned.slice(6)));
  }
  if (cleaned.startsWith("${HOME}/")) {
    return normalizeHomePath(path.posix.join(homeDir, cleaned.slice(8)));
  }
  if (path.posix.isAbsolute(cleaned)) {
    return normalizeHomePath(path.posix.normalize(cleaned));
  }
  return normalizeHomePath(path.posix.resolve(currentCwd, cleaned));
}

function isBroadScanRoot(
  rawTarget: string,
  homeDir: string,
  currentCwd: string,
): boolean {
  const resolved = resolveCandidateScanPath(rawTarget, homeDir, currentCwd);
  if (!resolved) return false;
  const broadRoots = new Set<string>([
    "/",
    "/Users",
    "/home",
    homeDir,
    `${homeDir}/Library`,
    `${homeDir}/Library/CloudStorage`,
    `${homeDir}/Library/Mobile Documents`,
  ]);
  return broadRoots.has(resolved);
}

function parseDepthValue(raw: string | undefined): number | null {
  if (!raw || !/^\d+$/.test(raw)) return null;
  const num = Number.parseInt(raw, 10);
  return Number.isFinite(num) ? num : null;
}

function formatScanTargetLabel(
  rawTarget: string,
  homeDir: string,
  currentCwd: string,
): string {
  const trimmed = rawTarget.trim();
  const value = trimmed === "." || trimmed === "./" || !trimmed ? currentCwd || trimmed || "." : trimmed;
  return value === homeDir ? "~" : value;
}

/**
 * Detects unconstrained recursive filesystem scans rooted at `/`, `~`, `$HOME`,
 * `/Users`, `/home`, `<home>/Library`, `<home>/Library/CloudStorage`, or
 * `<home>/Library/Mobile Documents` (which hang, consume heavy CPU, and trigger
 * macOS TCC privacy prompts for CloudStorage/Downloads/Desktop/Documents).
 */
export function detectBroadFilesystemScanCommand(
  command: string,
  options?: {
    readonly homeDir?: string;
    readonly cwd?: string;
  },
): BroadFilesystemScanMatch | null {
  const homeDir = normalizeHomePath(options?.homeDir ?? os.homedir());
  let currentCwd = normalizeHomePath(options?.cwd ?? process.cwd());

  for (const segment of splitShellCommandSegments(command)) {
    const rawTokens = tokenizeShellSegment(segment.text);
    const { tokens } = unwrapCommandTokens(rawTokens);
    if (tokens.length === 0) continue;

    // Strip simple trailing redirections like `2>/dev/null` so they are never treated as paths.
    const args = tokens.filter(
      (tok) => !/^(?:\d*>>?|&>>?)/.test(tok),
    );
    if (args.length === 0) continue;

    const cmd = path.basename(args[0]!);

    // Track simple directory changes along `&&` / `;` / newline chains (not pipelines).
    if (cmd === "cd" && segment.separator !== "|" && segment.separator !== "||") {
      const dest = args[1] ?? "~";
      if (dest !== "-") {
        currentCwd = resolveCandidateScanPath(dest, homeDir, currentCwd);
      }
      continue;
    }

    if (cmd === "find") {
      let i = 1;
      const roots: string[] = [];
      // Skip leading BSD/GNU find traversal flags.
      while (i < args.length) {
        const tok = args[i]!;
        if (tok === "-f" && i + 1 < args.length) {
          roots.push(args[i + 1]!);
          i += 2;
          continue;
        }
        if (/^-[HLPEdsxX]$/.test(tok)) {
          i++;
          continue;
        }
        break;
      }
      // Collect explicit search roots until the first predicate/expression.
      while (i < args.length) {
        const tok = args[i]!;
        if (tok === "--") {
          i++;
          continue;
        }
        if (
          tok.startsWith("-") ||
          tok === "(" ||
          tok === ")" ||
          tok === "!" ||
          tok === ","
        ) {
          break;
        }
        roots.push(tok);
        i++;
      }
      // Check for a bounded `-maxdepth N`.
      let maxDepth: number | null = null;
      for (let j = i; j < args.length; j++) {
        const tok = args[j]!;
        if (tok === "-maxdepth" && j + 1 < args.length) {
          maxDepth = parseDepthValue(args[j + 1]);
          j++;
        } else if (tok.startsWith("-maxdepth=")) {
          maxDepth = parseDepthValue(tok.slice("-maxdepth=".length));
        }
      }
      if (maxDepth !== null && maxDepth <= BROAD_SCAN_MAX_SAFE_DEPTH) {
        continue;
      }
      const effectiveRoots = roots.length > 0 ? roots : ["."];
      for (const root of effectiveRoots) {
        if (isBroadScanRoot(root, homeDir, currentCwd)) {
          return {
            tool: "find",
            target: formatScanTargetLabel(root, homeDir, currentCwd),
          };
        }
      }
      continue;
    }

    if (cmd === "grep") {
      let recursive = false;
      let hasPatternFlag = false;
      const positionals: string[] = [];
      const valueFlags = new Set([
        "-e",
        "--regexp",
        "-f",
        "--file",
        "-m",
        "--max-count",
        "-A",
        "-B",
        "-C",
        "--context",
        "--after-context",
        "--before-context",
        "--include",
        "--exclude",
        "--exclude-dir",
        "--exclude-from",
        "--label",
        "-d",
        "--directories",
        "-D",
        "--devices",
      ]);
      for (let i = 1; i < args.length; i++) {
        const tok = args[i]!;
        if (tok === "--") {
          positionals.push(...args.slice(i + 1));
          break;
        }
        if (tok === "--recursive" || tok === "--dereference-recursive") {
          recursive = true;
          continue;
        }
        if (tok.startsWith("--")) {
          const eq = tok.indexOf("=");
          const flag = eq === -1 ? tok : tok.slice(0, eq);
          if (flag === "--regexp" || flag === "--file") hasPatternFlag = true;
          if (eq === -1 && valueFlags.has(flag) && i + 1 < args.length) i++;
          continue;
        }
        if (tok.startsWith("-") && tok.length > 1) {
          if (/[rR]/.test(tok.slice(1))) recursive = true;
          if (/[ef]/.test(tok.slice(1))) hasPatternFlag = true;
          if (valueFlags.has(tok) && i + 1 < args.length) i++;
          continue;
        }
        positionals.push(tok);
      }
      if (!recursive) continue;
      const targets = hasPatternFlag
        ? positionals
        : positionals.length >= 2
          ? positionals.slice(1)
          : ["."];
      const effectiveTargets = targets.length > 0 ? targets : ["."];
      for (const target of effectiveTargets) {
        if (isBroadScanRoot(target, homeDir, currentCwd)) {
          return {
            tool: "grep -r",
            target: formatScanTargetLabel(target, homeDir, currentCwd),
          };
        }
      }
      continue;
    }

    if (cmd === "rg" || cmd === "ripgrep") {
      let maxDepth: number | null = null;
      let hasPatternFlag = false;
      const positionals: string[] = [];
      const valueFlags = new Set([
        "-e",
        "--regexp",
        "-f",
        "--file",
        "-g",
        "--glob",
        "--iglob",
        "-t",
        "--type",
        "-T",
        "--type-not",
        "-m",
        "--max-count",
        "-A",
        "-B",
        "-C",
        "--max-depth",
        "-d",
        "-j",
        "--threads",
        "--sort",
        "--sortr",
        "--max-filesize",
      ]);
      for (let i = 1; i < args.length; i++) {
        const tok = args[i]!;
        if (tok === "--") {
          positionals.push(...args.slice(i + 1));
          break;
        }
        if (tok === "--max-depth" || tok === "-d") {
          maxDepth = parseDepthValue(args[i + 1]);
          i++;
          continue;
        }
        if (tok.startsWith("--max-depth=")) {
          maxDepth = parseDepthValue(tok.slice("--max-depth=".length));
          continue;
        }
        if (tok.startsWith("--")) {
          const eq = tok.indexOf("=");
          const flag = eq === -1 ? tok : tok.slice(0, eq);
          if (flag === "--regexp" || flag === "--file") hasPatternFlag = true;
          if (eq === -1 && valueFlags.has(flag) && i + 1 < args.length) i++;
          continue;
        }
        if (tok.startsWith("-") && tok.length > 1) {
          if (tok === "-e" || tok === "-f") hasPatternFlag = true;
          if (valueFlags.has(tok) && i + 1 < args.length) i++;
          continue;
        }
        positionals.push(tok);
      }
      if (maxDepth !== null && maxDepth <= BROAD_SCAN_MAX_SAFE_DEPTH) {
        continue;
      }
      const targets = hasPatternFlag
        ? positionals
        : positionals.length >= 2
          ? positionals.slice(1)
          : ["."];
      const effectiveTargets = targets.length > 0 ? targets : ["."];
      for (const target of effectiveTargets) {
        if (isBroadScanRoot(target, homeDir, currentCwd)) {
          return {
            tool: "rg",
            target: formatScanTargetLabel(target, homeDir, currentCwd),
          };
        }
      }
      continue;
    }

    if (cmd === "fd" || cmd === "fdfind") {
      let maxDepth: number | null = null;
      const positionals: string[] = [];
      const valueFlags = new Set([
        "-d",
        "--max-depth",
        "--min-depth",
        "--exact-depth",
        "-e",
        "--extension",
        "-E",
        "--exclude",
        "-t",
        "--type",
        "-S",
        "--size",
        "-c",
        "--color",
        "-j",
        "--threads",
        "--changed-within",
        "--changed-before",
        "--base-directory",
        "--search-path",
      ]);
      for (let i = 1; i < args.length; i++) {
        const tok = args[i]!;
        if (tok === "--") {
          positionals.push(...args.slice(i + 1));
          break;
        }
        if (tok === "-d" || tok === "--max-depth") {
          maxDepth = parseDepthValue(args[i + 1]);
          i++;
          continue;
        }
        if (tok.startsWith("--max-depth=")) {
          maxDepth = parseDepthValue(tok.slice("--max-depth=".length));
          continue;
        }
        if (tok === "--search-path" && i + 1 < args.length) {
          positionals.push("__fd_path__:" + args[i + 1]!);
          i++;
          continue;
        }
        if (tok.startsWith("--search-path=")) {
          positionals.push("__fd_path__:" + tok.slice("--search-path=".length));
          continue;
        }
        if (tok.startsWith("--")) {
          const eq = tok.indexOf("=");
          const flag = eq === -1 ? tok : tok.slice(0, eq);
          if (eq === -1 && valueFlags.has(flag) && i + 1 < args.length) i++;
          continue;
        }
        if (tok.startsWith("-") && tok.length > 1) {
          if (valueFlags.has(tok) && i + 1 < args.length) i++;
          continue;
        }
        positionals.push(tok);
      }
      if (maxDepth !== null && maxDepth <= BROAD_SCAN_MAX_SAFE_DEPTH) {
        continue;
      }
      const explicitPaths = positionals
        .filter((p) => p.startsWith("__fd_path__:"))
        .map((p) => p.slice("__fd_path__:".length));
      const normalPos = positionals.filter((p) => !p.startsWith("__fd_path__:"));
      const targets =
        explicitPaths.length > 0
          ? explicitPaths
          : normalPos.length >= 2
            ? normalPos.slice(1)
            : normalPos.length === 1 && isBroadScanRoot(normalPos[0]!, homeDir, currentCwd)
              ? [normalPos[0]!]
              : ["."];
      for (const target of targets) {
        if (isBroadScanRoot(target, homeDir, currentCwd)) {
          return {
            tool: cmd,
            target: formatScanTargetLabel(target, homeDir, currentCwd),
          };
        }
      }
      continue;
    }

    if (cmd === "ls") {
      let recursive = false;
      const targets: string[] = [];
      for (let i = 1; i < args.length; i++) {
        const tok = args[i]!;
        if (tok === "--") {
          targets.push(...args.slice(i + 1));
          break;
        }
        if (tok === "--recursive") {
          recursive = true;
          continue;
        }
        if (tok.startsWith("-") && !tok.startsWith("--") && tok.length > 1) {
          if (tok.slice(1).includes("R")) recursive = true;
          continue;
        }
        if (tok.startsWith("--")) continue;
        targets.push(tok);
      }
      if (!recursive) continue;
      const effectiveTargets = targets.length > 0 ? targets : ["."];
      for (const target of effectiveTargets) {
        if (isBroadScanRoot(target, homeDir, currentCwd)) {
          return {
            tool: "ls -R",
            target: formatScanTargetLabel(target, homeDir, currentCwd),
          };
        }
      }
    }
  }

  return null;
}

function buildBroadScanBlockedMessage(
  match: BroadFilesystemScanMatch,
): string {
  return [
    `Blocked broad recursive scan (\`${match.tool}\` on \`${match.target}\`).`,
    "Scanning `/`, `~`, `$HOME`, `/Users`, or `~/Library` recursively can hang indefinitely, spike CPU, and trigger repeated macOS privacy prompts (e.g. Google Drive / CloudStorage, Downloads, Desktop, Documents).",
    "Scope the search to your workspace or a specific subdirectory (use `glob`/`grep`, `find . -name ...`, or `git worktree list`), limit depth with `-maxdepth 2`, or on macOS use Spotlight (`mdfind -name \"<file>\"`).",
  ].join(" ");
}

function buildUnboundedFollowHint(kind: string, backgroundJobId?: string): string {
  const stopAdvice = backgroundJobId
    ? ` Stop this background follow job with \`bash({ action: "stop", jobId: "${backgroundJobId}" })\` when you no longer need it.`
    : "";
  return `[Hint: Detected an unbounded \`${kind}\` command running in the foreground. Avoid blocking foreground bash turns with \`tail -f\` (including \`tail -f ... | grep ...\`); use a bounded snapshot (\`tail -n 200 <file>\`), wrap with \`timeout\`, or run with \`async: true\` + \`notify\` / \`action: "logs"\` / \`action: "stop"\`.${stopAdvice}]`;
}

function buildLongForegroundHint(elapsedSec: number): string {
  return `[Hint: This foreground bash command ran for ${elapsedSec}s. For long-running commands, prefer \`async: true\` (background mode) and wait for completion notifications or inspect progress with \`action: "logs"\` instead of blocking the foreground turn.]`;
}

export interface BashJobManagerOptions {
  readonly longForegroundHintMs?: number;
  readonly maxBackgroundJobMs?: number;
  readonly heavyTasks?: HeavyTaskService;
}

export class BashJobManager {
  private readonly kernel?: Kernel;
  private readonly heavyTasksOverride?: HeavyTaskService;
  /** Runs the commands of sessions seeded from untrusted content. */
  readonly sandbox: SandboxService;
  private readonly jobs = new Map<string, InternalBashJob>();
  private readonly notificationListeners = new Set<BashJobNotificationHandler>();
  private readonly longForegroundHintMs: number;
  private readonly maxBackgroundJobMs: number;
  private nextSeq = 0;
  private removeStatusContribution?: () => void;

  constructor(kernel?: Kernel, options?: BashJobManagerOptions) {
    this.kernel = kernel;
    this.heavyTasksOverride = options?.heavyTasks;
    this.sandbox = new SandboxService(kernel);
    this.longForegroundHintMs =
      options?.longForegroundHintMs ?? LONG_FOREGROUND_BASH_HINT_SEC * 1000;
    this.maxBackgroundJobMs = options?.maxBackgroundJobMs ?? MAX_BACKGROUND_JOB_MS;
    if (kernel) {
      this.registerStatusContributor(kernel);
    }
  }

  private getHeavyTaskService(): HeavyTaskService | undefined {
    return (
      this.heavyTasksOverride ??
      this.kernel?.services.tryGet<HeavyTaskService>(HEAVY_TASKS_SERVICE_NAME)
    );
  }

  private resolveParentHeavySlotToken(ctx?: ToolContext): string | undefined {
    const fromMeta =
      typeof ctx?.metadata?.heavySlotToken === "string"
        ? ctx.metadata.heavySlotToken.trim()
        : "";
    if (fromMeta) return fromMeta;
    const fromEnv = process.env[HEAVY_SLOT_TOKEN_ENV_VAR]?.trim() ?? "";
    return fromEnv || undefined;
  }

  getMaxBackgroundJobMs(): number {
    return this.maxBackgroundJobMs;
  }

  onNotification(handler: BashJobNotificationHandler): () => void {
    this.notificationListeners.add(handler);
    return () => {
      this.notificationListeners.delete(handler);
    };
  }

  private registerStatusContributor(kernel: Kernel): void {
    const contributor: StatusItemContributor = {
      id: BASH_STATUS_ITEM_ID,
      provide: (ctx): StatusItem | null => {
        const list = this.listJobs(ctx.sessionId);
        let activeJobs = 0;
        let activeServices = 0;
        let finishedCount = 0;
        for (const j of list) {
          if (j.status === "queued" || j.status === "running" || j.status === "ready") {
            if (j.kind === "service") activeServices++;
            else activeJobs++;
          } else if (
            j.status === "done" ||
            j.status === "error" ||
            j.status === "killed"
          ) {
            finishedCount++;
          }
        }
        const recentCount = Math.min(10, finishedCount);
        if (activeJobs === 0 && activeServices === 0 && recentCount === 0) {
          return null;
        }
        if (activeJobs === 0 && activeServices === 0 && recentCount > 0) {
          return {
            id: BASH_STATUS_ITEM_ID,
            group: "left",
            priority: 60,
            icon: "terminal",
            text: `${recentCount} recent`,
            tooltip: `0 active, ${recentCount} recent finished`,
            command: {
              id: "session.jobs",
              ...(ctx.sessionId ? { input: { sessionId: ctx.sessionId } } : {}),
            },
          };
        }
        const parts: string[] = [];
        if (activeJobs > 0) parts.push(`${activeJobs} ${activeJobs === 1 ? "job" : "jobs"}`);
        if (activeServices > 0) parts.push(`${activeServices} ${activeServices === 1 ? "svc" : "svcs"}`);
        return {
          id: BASH_STATUS_ITEM_ID,
          group: "left",
          priority: 60,
          icon: "terminal",
          text: parts.join(" · "),
          tooltip: `${activeJobs} background job(s), ${activeServices} service(s)`,
          command: {
            id: "session.jobs",
            ...(ctx.sessionId ? { input: { sessionId: ctx.sessionId } } : {}),
          },
        };
      },
    };
    this.removeStatusContribution = kernel.contributions.add(
      STATUS_CONTRIBUTION_POINT,
      contributor,
      "core:bash",
    );
  }

  /**
   * Asks the session service to repair a deleted working directory (e.g. a
   * cleaned-up worktree) so bash calls do not loop on a missing cwd.
   */
  private recoverMissingCwd(sessionId: string, staleCwd: string): string | undefined {
    const sessions = this.kernel?.services.tryGet<{
      ensureValidCwd?(id: string): string | undefined;
    }>("sessions");
    if (!sessions?.ensureValidCwd) return undefined;
    try {
      const next = sessions.ensureValidCwd(sessionId);
      if (
        next &&
        path.resolve(next) !== path.resolve(staleCwd) &&
        isExistingDirectory(next)
      ) {
        return next;
      }
    } catch {
      // Recovery is best-effort; fall through to the actionable error.
    }
    return undefined;
  }

  private toSnapshot(job: InternalBashJob): BashJobSnapshot {
    return {
      id: job.id,
      sessionId: job.sessionId,
      kind: job.kind,
      ...(job.name ? { name: job.name } : {}),
      command: job.command,
      cwd: job.cwd,
      status: job.status,
      ...(job.proc?.pid !== undefined ? { pid: job.proc.pid } : {}),
      ...(job.exitCode !== undefined ? { exitCode: job.exitCode } : {}),
      startedAt: job.startedAt,
      ...(job.endedAt !== undefined ? { endedAt: job.endedAt } : {}),
      ...(job.kind === "service" ? { ready: job.ready } : {}),
      ...(job.notifyPattern ? { notifyPattern: job.notifyPattern } : {}),
      ...(job.kind === "job" && this.maxBackgroundJobMs > 0
        ? { maxDurationMs: this.maxBackgroundJobMs }
        : {}),
      ...(job.kind === "job" &&
      (job.status === "running" || job.status === "ready") &&
      job.backgroundDeadlineAt !== undefined
        ? { expiresAt: job.backgroundDeadlineAt }
        : {}),
      ...(job.heavyWait ? { heavyWait: job.heavyWait } : {}),
      outputTail: job.output.slice(-4000),
    };
  }

  private resolveRootSessionId(sessionId: string): string | undefined {
    const trimmed = sessionId.trim();
    if (!trimmed || trimmed === "default") return undefined;
    const sessionSvc = this.kernel?.services.tryGet<{
      getSession?(id: string): { id: string; parentSessionId?: string } | undefined;
    }>("sessions");
    if (!sessionSvc?.getSession) return trimmed;

    let current = trimmed;
    const visited = new Set<string>([current]);
    while (true) {
      const snap = sessionSvc.getSession(current);
      if (snap?.id && snap.id !== current) {
        current = snap.id;
        visited.add(current);
      }
      const parent = snap?.parentSessionId?.trim();
      if (!parent || visited.has(parent)) {
        return current;
      }
      visited.add(parent);
      current = parent;
    }
  }

  private emitChanged(sessionId: string): void {
    this.kernel?.events.emit(BASH_JOBS_CHANGED_TOPIC, {
      sessionId,
      jobs: this.listJobs(sessionId),
    });
  }

  private emitNotification(
    job: InternalBashJob,
    reason: "completed" | "notify",
    matchedLine?: string,
  ): void {
    const snap = this.toSnapshot(job);
    for (const listener of this.notificationListeners) {
      try {
        listener({
          sessionId: job.sessionId,
          job: snap,
          reason,
          ...(matchedLine ? { matchedLine } : {}),
        });
      } catch {
        // Isolate listener failures
      }
    }
  }

  listJobs(sessionId?: string): BashJobSnapshot[] {
    this.pruneFinishedJobs();
    const out: BashJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (!job.promotedToBackground) continue;
      if (!sessionId || sessionId === "all" || job.sessionId === sessionId) {
        out.push(this.toSnapshot(job));
      }
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /** Whether a foreground or background command (not a service) has been running since `cutoff`. */
  hasCommandRunningSince(cutoff: number): boolean {
    for (const job of this.jobs.values()) {
      if (job.kind === "job" && job.status === "running" && job.startedAt <= cutoff) return true;
    }
    return false;
  }

  /** Lists promoted background jobs and services owned by any session in `sessionIds`. */
  listJobsInSessions(sessionIds: ReadonlySet<string>): BashJobSnapshot[] {
    this.pruneFinishedJobs();
    const out: BashJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (!job.promotedToBackground) continue;
      if (sessionIds.has(job.sessionId)) {
        out.push(this.toSnapshot(job));
      }
    }
    return out.sort((a, b) => a.startedAt - b.startedAt);
  }

  /**
   * Stops active promoted background jobs owned by any session in `sessionIds`.
   * Managed services (`kind === "service"`) stay running unless `includeServices` is true.
   */
  killJobsInSessions(
    sessionIds: ReadonlySet<string>,
    options?: { readonly includeServices?: boolean },
  ): {
    readonly stoppedJobs: BashJobSnapshot[];
    readonly keptServices: BashJobSnapshot[];
  } {
    const includeServices = options?.includeServices === true;
    const stoppedJobs: BashJobSnapshot[] = [];
    const keptServices: BashJobSnapshot[] = [];
    for (const job of this.jobs.values()) {
      if (!job.promotedToBackground || !sessionIds.has(job.sessionId)) continue;
      if (job.status !== "queued" && job.status !== "running" && job.status !== "ready") continue;
      if (job.kind === "service" && !includeServices) {
        keptServices.push(this.toSnapshot(job));
        continue;
      }
      const killed = this.killJob(job.id, job.sessionId);
      if (killed) {
        stoppedJobs.push(killed);
      }
    }
    return {
      stoppedJobs: stoppedJobs.sort((a, b) => a.startedAt - b.startedAt),
      keptServices: keptServices.sort((a, b) => a.startedAt - b.startedAt),
    };
  }

  private pruneFinishedJobs(now = Date.now()): void {
    const FINISHED_TTL_MS = 30 * 60_000;
    const MAX_FINISHED_JOBS = 50;
    const finished: InternalBashJob[] = [];
    for (const job of this.jobs.values()) {
      if (job.status === "queued" || job.status === "running" || job.status === "ready") continue;
      const ended = job.endedAt ?? job.startedAt;
      if (now - ended > FINISHED_TTL_MS) {
        this.jobs.delete(job.id);
      } else {
        finished.push(job);
      }
    }
    if (finished.length > MAX_FINISHED_JOBS) {
      finished.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
      const excess = finished.length - MAX_FINISHED_JOBS;
      for (let i = 0; i < excess; i++) {
        this.jobs.delete(finished[i]!.id);
      }
    }
  }

  private findJob(idOrName: string, sessionId?: string): InternalBashJob | undefined {
    const direct = this.jobs.get(idOrName);
    if (direct && (!sessionId || sessionId === "all" || direct.sessionId === sessionId)) {
      return direct;
    }
    for (const job of this.jobs.values()) {
      if (
        job.name === idOrName &&
        (!sessionId || sessionId === "all" || job.sessionId === sessionId)
      ) {
        return job;
      }
    }
    return undefined;
  }

  private clearBackgroundTimeout(job: InternalBashJob): void {
    if (job.backgroundTimeoutTimer) {
      clearTimeout(job.backgroundTimeoutTimer);
      job.backgroundTimeoutTimer = undefined;
    }
    job.backgroundDeadlineAt = undefined;
  }

  private scheduleBackgroundTimeout(job: InternalBashJob): void {
    if (job.kind !== "job" || this.maxBackgroundJobMs <= 0) return;
    this.clearBackgroundTimeout(job);
    const limitMs = this.maxBackgroundJobMs;
    job.backgroundDeadlineAt = Date.now() + limitMs;
    const timer = setTimeout(() => {
      job.backgroundTimeoutTimer = undefined;
      if (job.status !== "running" && job.status !== "ready") return;
      const limitLabel =
        limitMs >= 60_000
          ? `${Math.round(limitMs / 60_000)}m`
          : `${Math.max(1, Math.round(limitMs / 1000))}s`;
      const notice = `\n[background:${job.id}] Terminated after reaching the ${limitLabel} background job limit.\n`;
      job.output = (job.output + notice).slice(-MAX_JOB_LOG_CHARS);
      this.killJob(job.id, job.sessionId);
      this.emitNotification(job, "completed");
    }, limitMs);
    timer.unref?.();
    job.backgroundTimeoutTimer = timer;
  }

  killJob(idOrName: string, sessionId?: string): BashJobSnapshot | null {
    const job = this.findJob(idOrName, sessionId);
    if (!job) return null;
    this.clearBackgroundTimeout(job);
    if (job.status === "queued") {
      job.status = "killed";
      job.endedAt = Date.now();
      job.heavyWait = undefined;
      job.waitAbortController?.abort();
      job.waitAbortController = undefined;
      job.releaseHeavyLease?.();
      this.emitChanged(job.sessionId);
      return this.toSnapshot(job);
    }
    if (job.status === "running" || job.status === "ready") {
      job.status = "killed";
      job.endedAt = Date.now();
      job.heavyWait = undefined;
      const proc = job.proc;
      if (!proc) {
        job.releaseHeavyLease?.();
        this.emitChanged(job.sessionId);
        return this.toSnapshot(job);
      }
      const pid = proc.pid;
      if (proc.exitCode !== null || proc.signalCode !== null) {
        job.releaseHeavyLease?.();
        this.emitChanged(job.sessionId);
        return this.toSnapshot(job);
      }
      try {
        if (pid) {
          killProcessGroup(pid, "SIGTERM");
        } else {
          proc.kill("SIGTERM");
        }
      } catch {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }
      const escalate = setTimeout(() => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          return;
        }
        try {
          if (pid) {
            killProcessGroup(pid, "SIGKILL");
          } else {
            proc.kill("SIGKILL");
          }
        } catch {
          // already exited
        }
      }, 2_000);
      escalate.unref?.();
      this.emitChanged(job.sessionId);
    }
    return this.toSnapshot(job);
  }

  /**
   * Terminates all active background bash jobs belonging to `sessionId`
   * (called when a session or subagent is disposed).
   */
  disposeSessionJobs(sessionId: string): number {
    this.sandbox.disposeSession(sessionId);
    let killed = 0;
    for (const job of this.jobs.values()) {
      if (
        job.sessionId === sessionId &&
        (job.status === "queued" || job.status === "running" || job.status === "ready")
      ) {
        this.killJob(job.id, sessionId);
        killed++;
      }
    }
    return killed;
  }

  getLogs(idOrName: string, sessionId?: string): string | null {
    const job = this.findJob(idOrName, sessionId);
    if (!job) return null;
    return job.output;
  }

  private async executeConfined(
    args: Readonly<Record<string, unknown>>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const refuse = (text: string): ToolResult => ({
      content: [{ type: "text", text }],
      isError: true,
    });
    if (
      (args.action !== undefined && args.action !== "run") ||
      args.async === true ||
      args.name !== undefined ||
      args.notify !== undefined ||
      args.ready !== undefined
    ) {
      return refuse(
        "This session has no background jobs or services. Run one foreground command with `command` and `timeout`.",
      );
    }
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return refuse('Missing required parameter "command".');
    const sessionId = ctx.metadata?.sessionId;
    if (!ctx.cwd || typeof sessionId !== "string" || !sessionId) {
      return refuse("This session cannot run commands: it has no working directory.");
    }
    const timeoutSec =
      typeof args.timeout === "number" && args.timeout > 0
        ? Math.min(args.timeout, MAX_BASH_TIMEOUT_SEC)
        : DEFAULT_BASH_TIMEOUT_SEC;
    return this.sandbox.run({
      command,
      cwd: ctx.cwd,
      sessionId,
      timeoutMs: timeoutSec * 1000,
      headChars: BASH_INLINE_HEAD_CHARS,
      tailChars: BASH_INLINE_TAIL_CHARS,
      ...(ctx.signal ? { signal: ctx.signal } : {}),
      ...(ctx.report ? { report: ctx.report } : {}),
    });
  }

  async execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    if (ctx?.metadata?.untrustedOrigin === true) return this.executeConfined(args, ctx);
    const action =
      typeof args.action === "string" ? args.action.toLowerCase() : "run";
    const sessionId =
      (typeof ctx?.metadata?.sessionId === "string" && ctx.metadata.sessionId) ||
      (typeof args.sessionId === "string" && args.sessionId) ||
      "default";

    if (action === "list") {
      const list = this.listJobs(sessionId);
      if (list.length === 0) {
        return {
          content: [
            {
              type: "text",
              text: "No background jobs or services.",
            },
          ],
        };
      }
      const lines = list.map(
        (j) =>
          `${j.id}${j.name ? ` (${j.name})` : ""} [${j.kind}:${j.status}] ${j.command}`,
      );
      return { content: [{ type: "text", text: lines.join("\n") }] };
    }

    if (action === "logs") {
      const target =
        (typeof args.jobId === "string" && args.jobId) ||
        (typeof args.name === "string" && args.name) ||
        "";
      if (!target) {
        return {
          content: [{ type: "text", text: 'Missing "jobId" or "name" for logs.' }],
          isError: true,
        };
      }
      const logs = this.getLogs(target, sessionId);
      if (logs === null) {
        return {
          content: [
            {
              type: "text",
              text: `Job or service "${target}" not found.`,
            },
          ],
          isError: true,
        };
      }
      const rawLogs = logs.trimEnd();
      if (!rawLogs) {
        return { content: [{ type: "text", text: "(no output yet)" }] };
      }
      const matchedJob = this.findJob(target, sessionId);
      const formatted = formatBashInlineOutput(rawLogs, {
        sessionId,
        jobId: matchedJob?.id ?? target,
      });
      return {
        content: [{ type: "text", text: formatted.text }],
        ...(formatted.spillPath
          ? { details: { spillPath: formatted.spillPath, truncated: true } }
          : {}),
      };
    }

    if (action === "stop") {
      const target =
        (typeof args.jobId === "string" && args.jobId) ||
        (typeof args.name === "string" && args.name) ||
        "";
      if (!target) {
        return {
          content: [{ type: "text", text: 'Missing "jobId" or "name" for stop.' }],
          isError: true,
        };
      }
      const killed = this.killJob(target, sessionId);
      if (!killed) {
        return {
          content: [
            {
              type: "text",
              text: `Job or service "${target}" not found.`,
            },
          ],
          isError: true,
        };
      }
      return {
        content: [
          {
            type: "text",
            text: `Stopped ${killed.kind} ${killed.id}${killed.name ? ` (${killed.name})` : ""}.`,
          },
        ],
      };
    }

    if (action === "restart") {
      const target =
        (typeof args.jobId === "string" && args.jobId) ||
        (typeof args.name === "string" && args.name) ||
        "";
      const existing = target ? this.findJob(target, sessionId) : undefined;
      if (!existing) {
        return {
          content: [
            {
              type: "text",
              text: `Service "${target}" not found.`,
            },
          ],
          isError: true,
        };
      }
      this.killJob(existing.id, sessionId);
      return this.execute(
        {
          command: existing.command,
          ...(existing.name ? { name: existing.name } : {}),
          ...(existing.readySpec !== undefined ? { ready: existing.readySpec } : {}),
          ...(existing.notifyPattern ? { notify: existing.notifyPattern } : {}),
          async: existing.kind === "job",
        },
        { ...ctx, cwd: existing.cwd },
      );
    }

    // action === "run"
    const command = typeof args.command === "string" ? args.command.trim() : "";
    if (!command) {
      return {
        content: [{ type: "text", text: 'Missing required parameter "command".' }],
        isError: true,
      };
    }

    const cwd = ctx?.cwd || process.cwd();
    const serviceName =
      typeof args.name === "string" && args.name.trim().length > 0
        ? args.name.trim()
        : undefined;
    const isService = Boolean(serviceName);
    const runAsync = args.async === true;
    const timeoutSec =
      typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
        ? Math.min(MAX_BASH_TIMEOUT_SEC, args.timeout)
        : DEFAULT_BASH_TIMEOUT_SEC;
    const readyTimeoutSec =
      typeof args.readyTimeout === "number" &&
      Number.isFinite(args.readyTimeout) &&
      args.readyTimeout > 0
        ? args.readyTimeout
        : 30;

    let notifyRegex: RegExp | undefined;
    const notifyPattern =
      typeof args.notify === "string" && args.notify.length > 0
        ? args.notify
        : undefined;
    if (notifyPattern) {
      try {
        notifyRegex = new RegExp(notifyPattern);
      } catch (err) {
        return {
          content: [
            {
              type: "text",
              text: `Invalid notify regex "${notifyPattern}": ${err instanceof Error ? err.message : String(err)}`,
            },
          ],
          isError: true,
        };
      }
    }

    const readySpec =
      typeof args.ready === "string" || typeof args.ready === "number"
        ? args.ready
        : undefined;

    // If restarting an existing service with same name, stop old one first
    if (serviceName) {
      const prev = this.findJob(serviceName, sessionId);
      if (
        prev &&
        (prev.status === "queued" ||
          prev.status === "running" ||
          prev.status === "ready")
      ) {
        this.killJob(prev.id, sessionId);
      }
    }

    if (!isExistingDirectory(cwd)) {
      const liveSessionId =
        sessionId !== "default"
          ? sessionId
          : (typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId === "string"
              ? (ctx as { sessionId?: string }).sessionId
              : undefined);
      const recovered = liveSessionId
        ? this.recoverMissingCwd(liveSessionId, cwd)
        : undefined;
      if (recovered) {
        const res = await this.execute(args, {
          ...ctx,
          cwd: recovered,
        });
        const notice = `[Working directory "${cwd}" no longer exists; ran in recovered directory "${recovered}".]`;
        return {
          ...res,
          content: [{ type: "text", text: notice }, ...res.content],
        };
      }
      const nearest = nearestExistingDirectory(cwd);
      const sessionHint = liveSessionId ?? sessionId;
      const text = [
        `Working directory "${cwd}" does not exist on disk (it may have been deleted, e.g. after a worktree cleanup) and could not be recovered automatically.`,
        nearest ? `Nearest existing parent directory: ${nearest}.` : undefined,
        `Do not retry bash in this session: every call fails before it runs, even with \`cd\` or \`git -C\`. Use \`read\`/\`grep\`/\`glob\` with absolute paths, or ask the user to run \`mira session move ${sessionHint !== "default" ? sessionHint : "<session-id>"} ${nearest ?? "<existing-dir>"}\` to move the session.`,
      ]
        .filter((s): s is string => Boolean(s))
        .join(" ");
      return {
        content: [{ type: "text", text }],
        isError: true,
      };
    }

    const broadScan = detectBroadFilesystemScanCommand(command, {
      homeDir: os.homedir(),
      cwd,
    });
    if (broadScan) {
      return {
        content: [
          {
            type: "text",
            text: buildBroadScanBlockedMessage(broadScan),
          },
        ],
        isError: true,
      };
    }

    const id = isService ? `svc_${++this.nextSeq}` : `bg_${++this.nextSeq}`;
    const heavyTasks = this.getHeavyTaskService();
    // Services without `ready` never hold a slot; services with `ready` hold only until ready/exit/readyTimeout.
    const needsHeavySlot =
      Boolean(heavyTasks) &&
      !(isService && readySpec === undefined) &&
      heavyTasks!.classify(command, cwd);
    const parentHeavyToken = needsHeavySlot
      ? this.resolveParentHeavySlotToken(ctx)
      : undefined;

    const buildChildEnv = async (
      effectivePath: string,
      lease?: HeavyTaskLease,
    ): Promise<NodeJS.ProcessEnv> => {
      const rootSessionId = this.resolveRootSessionId(sessionId);
      const githubAppEnv =
        (await this.kernel?.services
          .tryGet<GithubAppService>(GITHUB_APP_SERVICE_NAME)
          ?.sessionEnv(cwd)) ?? {};
      return {
        ...process.env,
        ...(effectivePath ? { PATH: effectivePath } : {}),
        ...(rootSessionId
          ? {
              MIRA_SESSION_ID: rootSessionId,
            }
          : {}),
        ...(sessionId && sessionId !== "default"
          ? { MIRA_AGENT_SESSION_ID: sessionId }
          : {}),
        ...(lease?.token ? { [HEAVY_SLOT_TOKEN_ENV_VAR]: lease.token } : {}),
        ...githubAppEnv,
      };
    };

    const bindLeaseToJob = (
      targetJob: InternalBashJob,
      lease: HeavyTaskLease | undefined,
    ): (() => void) => {
      let released = false;
      const releaseLease = () => {
        if (released) return;
        released = true;
        targetJob.heavyLease = undefined;
        lease?.release();
      };
      targetJob.heavyLease = lease;
      targetJob.releaseHeavyLease = releaseLease;
      return releaseLease;
    };

    const attachHeavyLeaseToProc = (
      targetJob: InternalBashJob,
      targetProc: ChildProcess,
      lease: HeavyTaskLease | undefined,
    ): (() => void) => {
      const releaseLease = bindLeaseToJob(targetJob, lease);
      if (lease && targetProc.pid !== undefined) {
        lease.attachPid(targetProc.pid);
      }
      // Release on real process `exit` (not `close`, which a grandchild holding stdout can delay)
      // and on spawn `error`.
      targetProc.once("exit", releaseLease);
      targetProc.once("error", releaseLease);
      return releaseLease;
    };

    const wireJobProcEvents = (
      targetJob: InternalBashJob,
      targetProc: ChildProcess,
      opts?: {
        readonly reportForegroundStream?: boolean;
        readonly traceDonePromise?: Promise<void>;
        readonly finalizeLineSteps?: (
          exitCode: number | null,
          aborted?: boolean,
        ) => void;
      },
    ): Promise<number | null> => {
      const appendOutput = (stream: "stdout" | "stderr", chunk: string) => {
        targetJob.output = (targetJob.output + chunk).slice(-MAX_JOB_LOG_CHARS);
        if (opts?.reportForegroundStream && !targetJob.promotedToBackground) {
          ctx?.report?.({ kind: "stream", stream, chunk });
        }
        if (targetJob.promotedToBackground && targetJob.status !== "killed" && targetJob.notifyRegex) {
          for (const line of chunk.split("\n")) {
            if (line && targetJob.notifyRegex.test(line)) {
              targetJob.notifiedMatches++;
              this.emitNotification(targetJob, "notify", line);
              break;
            }
          }
        }
      };

      targetProc.stdout?.on("data", (buf: Buffer) =>
        appendOutput("stdout", buf.toString("utf8")),
      );
      targetProc.stderr?.on("data", (buf: Buffer) =>
        appendOutput("stderr", buf.toString("utf8")),
      );

      return new Promise<number | null>((resolve) => {
        targetProc.once("close", (code) => {
          this.clearBackgroundTimeout(targetJob);
          const finish = () => {
            targetJob.exitCode = code;
            targetJob.endedAt = Date.now();
            if (targetJob.status !== "killed") {
              targetJob.status = code === 0 ? "done" : "error";
            }
            opts?.finalizeLineSteps?.(code, targetJob.status === "killed");
            if (targetJob.promotedToBackground) {
              this.emitChanged(sessionId);
              if (targetJob.status !== "killed") {
                this.emitNotification(targetJob, "completed");
              }
            }
            resolve(code);
          };
          if (opts?.traceDonePromise) {
            void opts.traceDonePromise.finally(finish);
          } else {
            finish();
          }
        });
        targetProc.once("error", (err) => {
          this.clearBackgroundTimeout(targetJob);
          appendOutput("stderr", `\n${err.message}\n`);
          targetJob.exitCode = -1;
          targetJob.endedAt = Date.now();
          if (targetJob.status !== "killed") {
            targetJob.status = "error";
          }
          opts?.finalizeLineSteps?.(-1, targetJob.status === "killed");
          if (targetJob.promotedToBackground) {
            this.emitChanged(sessionId);
            if (targetJob.status !== "killed") {
              this.emitNotification(targetJob, "completed");
            }
          }
          resolve(-1);
        });
      });
    };

    let heavyLease: HeavyTaskLease | undefined;

    // Immediate async background job that needs a heavy slot: return `queued` at once if slots are full.
    if (runAsync && !isService && needsHeavySlot && heavyTasks) {
      if (ctx?.signal?.aborted) {
        return {
          content: [
            {
              type: "text",
              text: "Command aborted.",
            },
          ],
          isError: true,
        };
      }

      const waitAbortController = new AbortController();
      const onTurnAbort = () => waitAbortController.abort();
      ctx?.signal?.addEventListener("abort", onTurnAbort, { once: true });

      const queuedJob: InternalBashJob = {
        id,
        sessionId,
        kind: "job",
        command,
        cwd,
        startedAt: Date.now(),
        ...(notifyRegex ? { notifyRegex } : {}),
        ...(notifyPattern ? { notifyPattern } : {}),
        status: "queued",
        ready: false,
        output: "",
        notifiedMatches: 0,
        promotedToBackground: true,
        waitAbortController,
      };

      let jobRegistered = false;
      let queuedWaitInfo: HeavyTaskWaitInfo | undefined;
      const acquirePromise = heavyTasks.acquire({
        sessionId,
        command,
        cwd,
        signal: waitAbortController.signal,
        ...(parentHeavyToken ? { parentToken: parentHeavyToken } : {}),
        onWait: (info) => {
          if (info) {
            queuedWaitInfo = info;
            queuedJob.heavyWait = info;
          } else {
            queuedJob.heavyWait = undefined;
          }
          if (jobRegistered) {
            this.emitChanged(sessionId);
          }
        },
      });

      if (queuedWaitInfo !== undefined) {
        this.jobs.set(queuedJob.id, queuedJob);
        jobRegistered = true;
        this.emitChanged(sessionId);

        void acquirePromise.then(
          async (lease) => {
            ctx?.signal?.removeEventListener("abort", onTurnAbort);
            queuedJob.waitAbortController = undefined;
            queuedJob.heavyWait = undefined;
            const releaseLease = bindLeaseToJob(queuedJob, lease);
            const isCancelled = (): boolean =>
              queuedJob.status === "killed" || !this.jobs.has(queuedJob.id);
            if (isCancelled()) {
              releaseLease();
              return;
            }
            let proc: ChildProcess;
            try {
              const childEnv = await buildChildEnv(process.env.PATH ?? "", lease);
              if (isCancelled()) {
                releaseLease();
                return;
              }
              const shell = shellInvocation(command);
              proc = spawn(shell.file, shell.args, {
                cwd,
                env: { ...childEnv, ...shell.env },
                // Windows kills the tree with taskkill; detaching would open a console.
                detached: process.platform !== "win32",
                stdio: ["pipe", "pipe", "pipe"],
              });
            } catch (err) {
              releaseLease();
              if (isCancelled()) {
                return;
              }
              queuedJob.status = "error";
              queuedJob.exitCode = -1;
              queuedJob.endedAt = Date.now();
              queuedJob.output = (
                queuedJob.output +
                `\n${err instanceof Error ? err.message : String(err)}\n`
              ).slice(-MAX_JOB_LOG_CHARS);
              this.emitChanged(sessionId);
              this.emitNotification(queuedJob, "completed");
              return;
            }

            queuedJob.proc = proc;
            queuedJob.status = "running";
            queuedJob.startedAt = Date.now();
            attachHeavyLeaseToProc(queuedJob, proc, lease);
            void wireJobProcEvents(queuedJob, proc);
            this.scheduleBackgroundTimeout(queuedJob);
            this.emitChanged(sessionId);
          },
          () => {
            ctx?.signal?.removeEventListener("abort", onTurnAbort);
            queuedJob.waitAbortController = undefined;
            queuedJob.heavyWait = undefined;
            if (queuedJob.status === "queued") {
              queuedJob.status = "killed";
              queuedJob.endedAt = Date.now();
              this.emitChanged(sessionId);
            }
          },
        );

        return {
          content: [
            {
              type: "text",
              text: `[background:${queuedJob.id}] Queued (waiting for heavy-task slot): ${command}`,
            },
          ],
        };
      }

      // Slot was immediately available; pass lease into the normal spawn path below.
      try {
        heavyLease = await acquirePromise;
      } catch {
        ctx?.signal?.removeEventListener("abort", onTurnAbort);
        return {
          content: [
            {
              type: "text",
              text: "Command aborted.",
            },
          ],
          isError: true,
        };
      }
      ctx?.signal?.removeEventListener("abort", onTurnAbort);
    }

    if (!heavyLease && needsHeavySlot && heavyTasks) {
      let reportedWaiting = false;
      try {
        heavyLease = await heavyTasks.acquire({
          sessionId,
          command,
          cwd,
          signal: ctx?.signal,
          ...(parentHeavyToken ? { parentToken: parentHeavyToken } : {}),
          onWait: (info) => {
            if (info) {
              reportedWaiting = true;
              ctx?.report?.({ kind: "waiting", wait: info });
            } else if (reportedWaiting) {
              reportedWaiting = false;
              ctx?.report?.({ kind: "waiting", wait: null });
            }
          },
        });
      } catch (err) {
        if (reportedWaiting) {
          reportedWaiting = false;
          ctx?.report?.({ kind: "waiting", wait: null });
        }
        if (
          (err instanceof Error && err.name === "AbortError") ||
          ctx?.signal?.aborted
        ) {
          return {
            content: [
              {
                type: "text",
                text: "Command aborted.",
              },
            ],
            isError: true,
          };
        }
        throw err;
      }
      if (ctx?.signal?.aborted) {
        heavyLease.release();
        return {
          content: [
            {
              type: "text",
              text: "Command aborted.",
            },
          ],
          isError: true,
        };
      }
    }

    let executedCommand = command;
    let rtkBinDir: string | undefined;
    const rtkStartedAt = Date.now();
    let linePlan: BashLinePlan | null = null;
    let proc: ChildProcess;
    try {
      // RTK rewrites into a command the permission checks never parsed, so not under PowerShell.
      if (!isService && !runAsync && !notifyPattern && process.platform !== "win32") {
        const rtkSvc = this.kernel?.services.tryGet<RtkService>(RTK_SERVICE_NAME);
        if (rtkSvc) {
          const rewritten = await rtkSvc.rewriteCommand(command, {
            cwd,
            signal: ctx?.signal,
          });
          if (rewritten.rewritten) {
            executedCommand = rewritten.command;
            rtkBinDir = rewritten.binDir;
          }
        }
      }

      linePlan = !isService && !runAsync ? buildBashLinePlan(executedCommand) : null;
      const currentPath = process.env.PATH ?? "";
      const effectivePath =
        rtkBinDir &&
        !currentPath
          .split(path.delimiter)
          .some((dir) => dir.trim() === rtkBinDir)
          ? currentPath
            ? `${rtkBinDir}${path.delimiter}${currentPath}`
            : rtkBinDir
          : currentPath;
      const childEnv = await buildChildEnv(effectivePath, heavyLease);
      if (ctx?.signal?.aborted) {
        heavyLease?.release();
        return {
          content: [
            {
              type: "text",
              text: "Command aborted.",
            },
          ],
          isError: true,
        };
      }
      const shell = linePlan ? null : shellInvocation(executedCommand);
      proc = !shell
        ? spawn(
            "/bin/bash",
            [
              "-c",
              `__mira_ln_base=$LINENO; trap 'printf "%d:%d\\n" "$((LINENO - __mira_ln_base))" "$?" >&3 2>/dev/null' DEBUG\n${linePlan!.script}`,
            ],
            {
              cwd,
              env: childEnv,
              detached: true,
              stdio: ["pipe", "pipe", "pipe", "pipe"],
            },
          )
        : spawn(shell.file, shell.args, {
            cwd,
            env: { ...childEnv, ...shell.env },
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "pipe"],
          });
    } catch (err) {
      heavyLease?.release();
      throw err;
    }

    const lineSteps = linePlan?.steps ?? null;

    const job: InternalBashJob = {
      id,
      sessionId,
      kind: isService ? "service" : "job",
      ...(serviceName ? { name: serviceName } : {}),
      command,
      cwd,
      startedAt: Date.now(),
      ...(notifyRegex ? { notifyRegex } : {}),
      ...(notifyPattern ? { notifyPattern } : {}),
      ...(readySpec !== undefined ? { readySpec } : {}),
      proc,
      status: "running",
      ready: false,
      output: "",
      notifiedMatches: 0,
      promotedToBackground: runAsync || isService,
    };

    const releaseHeavyLease = attachHeavyLeaseToProc(job, proc, heavyLease);

    let activeStepIdx = -1;
    let activeStepStartedAt = 0;
    const finalizeLineSteps = (exitCode: number | null, aborted = false) => {
      if (!lineSteps || job.promotedToBackground) return;
      const now = Date.now();
      if (activeStepIdx !== -1) {
        const activeStep = lineSteps[activeStepIdx]!;
        if (activeStep.status === "running") {
          activeStep.status = aborted || exitCode !== 0 ? "error" : "ok";
          activeStep.elapsedMs = Math.max(0, now - activeStepStartedAt);
        }
        activeStepIdx = -1;
      }
      for (const s of lineSteps) {
        if (s.status === "pending") {
          s.status = "skipped";
        }
      }
      ctx?.report?.({
        kind: "steps",
        steps: snapshotBashSteps(lineSteps),
      });
    };

    let traceDonePromise: Promise<void> = Promise.resolve();
    if (lineSteps) {
      ctx?.report?.({
        kind: "steps",
        steps: snapshotBashSteps(lineSteps),
      });
      const traceStream = proc.stdio[3];
      if (traceStream && "on" in traceStream) {
        let traceBuf = "";
        traceDonePromise = new Promise<void>((resolve) => {
          traceStream.once("end", resolve);
          traceStream.once("close", resolve);
          traceStream.once("error", resolve);
        });
        traceStream.on("data", (buf: Buffer) => {
          if (job.promotedToBackground) return;
          traceBuf += buf.toString("utf8");
          let nlIdx = traceBuf.indexOf("\n");
          while (nlIdx !== -1) {
            const rawEntry = traceBuf.slice(0, nlIdx).trim();
            traceBuf = traceBuf.slice(nlIdx + 1);
            nlIdx = traceBuf.indexOf("\n");
            if (!rawEntry) continue;
            const sep = rawEntry.indexOf(":");
            if (sep === -1) continue;
            const lineNo = Number.parseInt(rawEntry.slice(0, sep), 10);
            const prevExit = Number.parseInt(rawEntry.slice(sep + 1), 10);
            if (!Number.isFinite(lineNo) || lineNo < 1) continue;
            const stepIdx = findStepIndexForLine(lineSteps, lineNo);
            if (stepIdx === -1 || stepIdx === activeStepIdx) continue;
            const now = Date.now();
            if (activeStepIdx !== -1) {
              const prevStep = lineSteps[activeStepIdx]!;
              if (prevStep.status === "running") {
                prevStep.status = prevExit !== 0 ? "error" : "ok";
                prevStep.elapsedMs = Math.max(0, now - activeStepStartedAt);
              }
            }
            const nextStep = lineSteps[stepIdx]!;
            nextStep.status = "running";
            activeStepIdx = stepIdx;
            activeStepStartedAt = now;
            ctx?.report?.({
              kind: "steps",
              steps: snapshotBashSteps(lineSteps),
              current: nextStep.id,
            });
          }
        });
      }
    }

    const exitPromise = wireJobProcEvents(job, proc, {
      reportForegroundStream: true,
      traceDonePromise,
      finalizeLineSteps,
    });

    // Managed long-running service
    if (isService) {
      this.jobs.set(job.id, job);
      this.emitChanged(sessionId);

      if (readySpec !== undefined) {
        let readyOk = false;
        try {
          readyOk = await this.waitForServiceReady(
            job,
            readySpec,
            readyTimeoutSec * 1000,
            exitPromise,
          );
        } finally {
          // Services never hold a heavy-task slot past ready, early exit, or readyTimeout.
          releaseHeavyLease();
        }
        if (readyOk) {
          job.ready = true;
          job.status = "ready";
          this.emitChanged(sessionId);
          return {
            content: [
              {
                type: "text",
                text: `[service:${serviceName} (${job.id}) ready]\n${job.output.slice(-2000)}`.trim(),
              },
            ],
          };
        }
        return {
          content: [
            {
              type: "text",
              text: `[service:${serviceName} (${job.id}) not ready after ${readyTimeoutSec}s (status=${job.status})]\n${job.output.slice(-2000)}`.trim(),
            },
          ],
          isError: job.status === "error",
        };
      }

      return {
        content: [
          {
            type: "text",
            text: `[service:${serviceName} (${job.id}) started] pid=${proc.pid ?? "?"}`,
          },
        ],
      };
    }

    // Immediate async background job
    if (runAsync) {
      this.jobs.set(job.id, job);
      this.scheduleBackgroundTimeout(job);
      this.emitChanged(sessionId);
      return {
        content: [
          {
            type: "text",
            text: `[background:${job.id}] Started in background (pid=${proc.pid ?? "?"}): ${command}`,
          },
        ],
      };
    }

    // Register foreground job so abort & disposeAll can always kill its detached process group.
    this.jobs.set(job.id, job);
    this.pruneFinishedJobs();

    const unboundedFollow = detectUnboundedFollowCommand(command);

    // Foreground command with automatic timeout-to-background promotion
    let timedOut = false;
    const outcome = await new Promise<"exited" | "timeout" | "aborted">(
      (resolve) => {
        if (ctx?.signal?.aborted) {
          resolve("aborted");
          return;
        }
        const timer = setTimeout(() => {
          timedOut = true;
          resolve("timeout");
        }, Math.round(timeoutSec * 1000));

        const onAbort = () => {
          clearTimeout(timer);
          resolve("aborted");
        };
        ctx?.signal?.addEventListener("abort", onAbort, { once: true });

        void exitPromise.then(() => {
          clearTimeout(timer);
          ctx?.signal?.removeEventListener("abort", onAbort);
          if (!timedOut) resolve("exited");
        });
      },
    );

    if (outcome === "aborted") {
      this.killJob(job.id, sessionId);
      this.jobs.delete(job.id);
      const formatted = formatBashInlineOutput(job.output, {
        sessionId,
        jobId: job.id,
      });
      const baseText = `Command aborted.\n${formatted.text}`;
      const hints = unboundedFollow ? `\n\n${buildUnboundedFollowHint(unboundedFollow)}` : "";
      return {
        content: [
          {
            type: "text",
            text: `${baseText}${hints}`,
          },
        ],
        isError: true,
      };
    }

    if (outcome === "timeout") {
      job.promotedToBackground = true;
      this.jobs.set(job.id, job);
      this.scheduleBackgroundTimeout(job);
      this.emitChanged(sessionId);
      const preview = job.output.slice(-2000);
      const hints: string[] = [];
      if (unboundedFollow) {
        hints.push(buildUnboundedFollowHint(unboundedFollow, job.id));
      } else if (
        this.longForegroundHintMs > 0 &&
        timeoutSec * 1000 >= this.longForegroundHintMs
      ) {
        hints.push(buildLongForegroundHint(Math.max(1, Math.round(timeoutSec))));
      }
      const hintSuffix = hints.length > 0 ? `\n\n${hints.join("\n")}` : "";
      return {
        content: [
          {
            type: "text",
            text: `[background:${job.id}] Command exceeded ${timeoutSec}s and was moved to background. Output will be delivered automatically when finished.${preview ? `\n\n${preview}` : ""}${hintSuffix}`,
          },
        ],
      };
    }

    // Finished in foreground — remove ephemeral foreground entry so it does not accumulate in memory.
    this.jobs.delete(job.id);
    const elapsedMs = Math.max(0, (job.endedAt ?? Date.now()) - job.startedAt);
    const code = job.exitCode ?? 0;
    const rawOutText = job.output.trimEnd();
    const formatted = rawOutText
      ? formatBashInlineOutput(rawOutText, { sessionId, jobId: job.id })
      : { text: "(no output)", truncated: false };
    const fgHints: string[] = [];
    if (unboundedFollow) {
      fgHints.push(buildUnboundedFollowHint(unboundedFollow));
    }
    if (this.longForegroundHintMs > 0 && elapsedMs >= this.longForegroundHintMs) {
      fgHints.push(buildLongForegroundHint(Math.max(1, Math.round(elapsedMs / 1000))));
    }
    const fgHintSuffix = fgHints.length > 0 ? `\n\n${fgHints.join("\n")}` : "";
    const outText = `${formatted.text}${fgHintSuffix}`;
    const rtkDetails = rtkBinDir
      ? {
          details: {
            rtk: this.kernel
              ?.services.tryGet<RtkService>(RTK_SERVICE_NAME)
              ?.readCommandSavings(cwd, rtkStartedAt, Date.now()) ?? {
              rewritten: true,
            },
          },
        }
      : {};
    if (code !== 0) {
      return {
        content: [{ type: "text", text: `${formatted.text}\n(exit code ${code})${fgHintSuffix}` }],
        isError: true,
        ...rtkDetails,
      };
    }
    return {
      content: [{ type: "text", text: outText }],
      ...rtkDetails,
    };
  }

  private async waitForServiceReady(
    job: InternalBashJob,
    readySpec: string | number,
    timeoutMs: number,
    exitPromise: Promise<number | null>,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const regex = typeof readySpec === "string" ? new RegExp(readySpec) : null;
    const port = typeof readySpec === "number" ? readySpec : null;

    let exited = false;
    void exitPromise.then(() => {
      exited = true;
    });

    while (Date.now() < deadline && !exited && job.status === "running") {
      if (regex?.test(job.output)) {
        return true;
      }
      if (port !== null && (await probeTcpPort(port, 250))) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    return false;
  }

  disposeAll(): void {
    this.sandbox.disposeAll();
    this.removeStatusContribution?.();
    this.removeStatusContribution = undefined;
    for (const job of this.jobs.values()) {
      this.clearBackgroundTimeout(job);
      if (job.status === "queued") {
        job.status = "killed";
        job.endedAt = Date.now();
        job.heavyWait = undefined;
        job.waitAbortController?.abort();
        job.waitAbortController = undefined;
        job.releaseHeavyLease?.();
      } else if (job.status === "running" || job.status === "ready") {
        job.status = "killed";
        job.endedAt = Date.now();
        job.heavyWait = undefined;
        const proc = job.proc;
        if (!proc) {
          job.releaseHeavyLease?.();
        } else {
          try {
            if (proc.pid) killProcessGroup(proc.pid, "SIGKILL");
            else proc.kill("SIGKILL");
          } catch {
            // ignore
          }
          if (proc.exitCode !== null || proc.signalCode !== null || !proc.pid) {
            job.releaseHeavyLease?.();
          }
        }
      }
    }
    this.jobs.clear();
  }
}

export function createCoreBashToolProvider(
  manager: BashJobManager,
  _kernel?: Kernel,
): ToolProvider {
  return {
    id: CORE_BASH_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [bashToolDefinition()];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== "bash") {
        return {
          content: [
            {
              type: "text",
              text: `Unknown bash tool: "${call.name}"`,
            },
          ],
          isError: true,
        };
      }
      return manager.execute(call.arguments, ctx);
    },
  };
}

export function registerCoreBashTool(kernel: Kernel): BashJobManager {
  if (!kernel.services.tryGet<RtkService>(RTK_SERVICE_NAME)) {
    kernel.services.register(
      RTK_SERVICE_NAME,
      new RtkService({ kernel }),
      "core",
    );
  }
  const existing = kernel.services.tryGet<BashJobManager>("bashJobs");
  if (existing) {
    return existing;
  }
  const manager = new BashJobManager(kernel);
  kernel.services.register("bashJobs", manager, "core");
  kernel.services.register(SANDBOX_SERVICE_NAME, manager.sandbox, "core");
  kernel.contributions.add(
    TOOL_EXTENSION_POINT,
    createCoreBashToolProvider(manager, kernel),
    "core",
  );
  return manager;
}
