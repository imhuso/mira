import { spawn } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Kernel } from "@mira/kernel";
import {
  AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  type AutomationSourceContribution,
  type AutomationSourceItem,
} from "@mira/ui-api";
import { z } from "zod";
import { killProcessGroup } from "./process-tree.ts";

export const COMMAND_AUTOMATION_SOURCE_ID = "command";
export const DEFAULT_COMMAND_SOURCE_TIMEOUT_SEC = 60;
export const MAX_COMMAND_SOURCE_TIMEOUT_SEC = 600;
export const MAX_COMMAND_SOURCE_STDOUT_BYTES = 1024 * 1024; // 1 MiB
export const MAX_COMMAND_SOURCE_STDERR_BYTES = 64 * 1024; // 64 KiB
export const MAX_COMMAND_SOURCE_STDERR_SUMMARY_CHARS = 500;
export const MAX_COMMAND_SOURCE_SCRIPT_BYTES = 512 * 1024; // 512 KiB

const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const TS_SCRIPT_EXTENSIONS = new Set([".ts", ".mts", ".cts", ".tsx"]);
const JS_SCRIPT_EXTENSIONS = new Set([".js", ".mjs", ".cjs"]);

export const commandSourceConfigSchema = z.object({
  script: z
    .string()
    .trim()
    .min(1, "script path is required")
    .describe("在自动化工作目录执行的脚本路径（不使用 Shell）"),
  args: z
    .array(z.string())
    .default([])
    .describe("传递给脚本的参数列表（argv，不经 Shell 解析）"),
  sha256: z
    .string()
    .regex(SHA256_HEX_RE, "sha256 must be a 64-character hex digest")
    .optional()
    .describe("脚本内容 SHA-256 锁定值（创建或更新时自动锁定，运行前强制校验）"),
  timeoutSec: z
    .number()
    .int()
    .min(1)
    .max(MAX_COMMAND_SOURCE_TIMEOUT_SEC)
    .default(DEFAULT_COMMAND_SOURCE_TIMEOUT_SEC)
    .describe("超时秒数（默认 60，上限 600）"),
  allowNetwork: z
    .boolean()
    .default(false)
    .describe("沙箱内是否允许网络访问（默认关闭）"),
});

export type CommandSourceConfig = z.infer<typeof commandSourceConfigSchema>;

export interface CommandDangerPattern {
  readonly id: string;
  readonly re: RegExp;
  readonly label: string;
}

const COMMAND_SOURCE_DANGER_PATTERNS: readonly CommandDangerPattern[] = [
  {
    id: "builtin.rm-root",
    re: /\brm\b[^;&|\n]*(?:-[a-z]*r[a-z]*f[a-z]*|-[a-z]*f[a-z]*r[a-z]*|-[a-z]*r[a-z]*\s+-[a-z]*f[a-z]*|-[a-z]*f[a-z]*\s+-[a-z]*r[a-z]*|--recursive[^;&|\n]*--force|--force[^;&|\n]*--recursive)\s+(\/(\s|$)|~(\/|\s|$)|\*(\s|$))/i,
    label: "recursive force delete of root/home/wildcard",
  },
  {
    id: "builtin.mkfs",
    re: /\bmkfs(\.[a-z0-9]+)?\b/i,
    label: "filesystem format (mkfs)",
  },
  {
    id: "builtin.dd-disk",
    re: /\bdd\b[^;&|]*\bof=\/dev\/(disk|sd|nvme|hd)/i,
    label: "raw disk overwrite (dd)",
  },
  {
    id: "builtin.fork-bomb",
    re: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
    label: "fork bomb",
  },
  {
    id: "builtin.git-force-push-main",
    re: /\bgit(?:\s+(?:-[Cc]\s+\S+|--(?:git-dir|work-tree)(?:=|\s+)\S+))*\s+push\b[^;&|\n]*(?:(?:--force(?!-with-lease)|-f)\b[^;&|\n]*\b(main|master)\b|\+(?:refs\/heads\/)?(main|master)\b|\+[^\s:]+:(?:refs\/heads\/)?(main|master)\b)/i,
    label: "force push to main/master",
  },
  {
    id: "script.pipe-to-shell",
    re: /\b(?:curl|wget)\b[^\n|]*\|\s*(?:sh|bash|zsh)\b/i,
    label: "remote script piped to shell",
  },
  {
    id: "script.sudo",
    re: /(?:^|[\s;|&(])sudo\s+/m,
    label: "privilege escalation (sudo)",
  },
  {
    id: "script.dynamic-eval",
    re: /\b(?:eval\s*\(|new\s+Function\s*\()/,
    label: "dynamic code evaluation (eval / new Function)",
  },
  {
    id: "script.shell-spawn",
    re: /\bshell\s*:\s*true\b|\bexecSync\s*\(/,
    label: "shell execution inside trigger script",
  },
  {
    id: "script.sensitive-paths",
    re: /(?:~|\/Users\/[^/\s]+|\/home\/[^/\s]+)\/(?:\.(?:ssh|aws|gnupg|mira(?:-dev)?)\b|Library\/Keychains\b)|\/Library\/Keychains\b|\/etc\/shadow\b/,
    label: "access to sensitive credential paths",
  },
];

export interface CommandDangerScanResult {
  readonly ok: boolean;
  readonly matchedRule?: CommandDangerPattern;
}

export function scanCommandSourceScript(content: string): CommandDangerScanResult {
  for (const rule of COMMAND_SOURCE_DANGER_PATTERNS) {
    if (rule.re.test(content)) {
      return { ok: false, matchedRule: rule };
    }
  }
  return { ok: true };
}

export function computeScriptSha256(bytes: Buffer): string {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

function resolveAndReadCommandScript(
  scriptInput: string,
  cwd: string | undefined,
): { readonly realPath: string; readonly bytes: Buffer; readonly sha256: string } {
  const effectiveCwd = cwd && cwd.trim().length > 0 ? cwd.trim() : process.cwd();
  const candidate = path.isAbsolute(scriptInput)
    ? path.resolve(scriptInput)
    : path.resolve(effectiveCwd, scriptInput);

  let stat: fs.Stats;
  try {
    stat = fs.statSync(candidate);
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    throw new Error(`Command source script not found at "${candidate}": ${reason}`);
  }
  if (!stat.isFile()) {
    throw new Error(`Command source script "${candidate}" is not a regular file`);
  }
  if (stat.size > MAX_COMMAND_SOURCE_SCRIPT_BYTES) {
    throw new Error(
      `Command source script "${candidate}" exceeds size limit (${MAX_COMMAND_SOURCE_SCRIPT_BYTES} bytes)`,
    );
  }

  const realPath = fs.realpathSync(candidate);
  const bytes = fs.readFileSync(realPath);
  const sha256 = computeScriptSha256(bytes);
  return { realPath, bytes, sha256 };
}

function isRunningUnderBun(): boolean {
  return typeof (globalThis as { Bun?: unknown }).Bun !== "undefined";
}

function resolveBunRuntimeBinary(): string {
  if (isRunningUnderBun()) {
    return process.execPath;
  }
  return "bun";
}

function resolveDirectInvocation(
  realScriptPath: string,
  args: readonly string[],
): { readonly bin: string; readonly argv: readonly string[]; readonly bunBeBun?: boolean } {
  const ext = path.extname(realScriptPath).toLowerCase();
  if (TS_SCRIPT_EXTENSIONS.has(ext)) {
    const bun = isRunningUnderBun();
    return {
      bin: resolveBunRuntimeBinary(),
      argv: [realScriptPath, ...args],
      // In compiled Bun single-file binaries (e.g. mira-core), process.execPath
      // is the compiled app itself; BUN_BE_BUN=1 makes it run as the embedded
      // Bun runtime instead of relaunching mira-core.
      ...(bun ? { bunBeBun: true } : {}),
    };
  }
  if (JS_SCRIPT_EXTENSIONS.has(ext)) {
    const bun = isRunningUnderBun();
    return {
      bin: process.execPath,
      argv: [realScriptPath, ...args],
      ...(bun ? { bunBeBun: true } : {}),
    };
  }
  try {
    fs.accessSync(realScriptPath, fs.constants.X_OK);
    return { bin: realScriptPath, argv: [...args] };
  } catch {
    throw new Error(
      `Command source script "${realScriptPath}" must be a .ts/.js file or have executable (+x) permission`,
    );
  }
}

interface InspectedCommandSource {
  readonly config: CommandSourceConfig & { readonly sha256: string };
  readonly realPath: string;
  readonly bytes: Buffer;
}

function inspectCommandSourceConfig(
  rawConfig: Record<string, unknown>,
  cwd: string | undefined,
): InspectedCommandSource {
  const parsed = commandSourceConfigSchema.safeParse(rawConfig ?? {});
  if (!parsed.success) {
    throw new Error(
      `Invalid config for source "${COMMAND_AUTOMATION_SOURCE_ID}": ${parsed.error.issues.map((i) => i.message).join("; ")}`,
    );
  }
  const cfg = parsed.data;
  const { realPath, bytes, sha256 } = resolveAndReadCommandScript(cfg.script, cwd);
  // Ensure the script can be invoked directly without a shell
  resolveDirectInvocation(realPath, cfg.args);

  const scan = scanCommandSourceScript(bytes.toString("utf8"));
  if (!scan.ok && scan.matchedRule) {
    throw new Error(
      `Command source script blocked by danger scan [${scan.matchedRule.id}]: ${scan.matchedRule.label}`,
    );
  }

  if (cfg.sha256 && cfg.sha256.toLowerCase() !== sha256) {
    throw new Error(
      `Command source script sha256 mismatch (expected ${cfg.sha256.toLowerCase()}, actual ${sha256})`,
    );
  }

  return { config: { ...cfg, sha256 }, realPath, bytes };
}

/**
 * Validates a `command` source config at create/update time, scans the target script
 * for dangerous patterns, verifies any provided `sha256`, and locks `sha256` into
 * the returned config object.
 */
export function prepareCommandSourceConfig(
  rawConfig: Record<string, unknown>,
  cwd: string | undefined,
): CommandSourceConfig & { readonly sha256: string } {
  return inspectCommandSourceConfig(rawConfig, cwd).config;
}

/** Approval requests stay usable for 10 minutes after creation. */
export const COMMAND_APPROVAL_TTL_MS = 10 * 60_000;
export const MAX_COMMAND_APPROVAL_PREVIEW_BYTES = 64 * 1024;

export type CommandApprovalStatus = "pending" | "approved" | "expired";

export interface CommandApprovalRequestView {
  readonly approvalRequestId: string;
  readonly status: CommandApprovalStatus;
  readonly cwd: string;
  readonly realPath: string;
  readonly config: CommandSourceConfig & { readonly sha256: string };
  /** Danger-scan verdict; scripts that match a rule are refused before a request exists. */
  readonly scan: { readonly ok: boolean };
  readonly createdAt: number;
  readonly expiresAt: number;
}

export interface CommandApprovalRequestDetail extends CommandApprovalRequestView {
  /** Script text preview for human review (truncated at MAX_COMMAND_APPROVAL_PREVIEW_BYTES). */
  readonly preview: string;
  readonly previewTruncated: boolean;
}

interface CommandApprovalEntry {
  readonly id: string;
  readonly fingerprint: string;
  readonly cwd: string;
  readonly realPath: string;
  readonly config: CommandSourceConfig & { readonly sha256: string };
  readonly createdAt: number;
  readonly expiresAt: number;
  status: "pending" | "approved";
}

function buildCommandApprovalFingerprint(
  config: CommandSourceConfig & { readonly sha256: string },
  realPath: string,
  cwd: string,
): string {
  return JSON.stringify({
    cwd,
    realPath,
    script: config.script,
    args: config.args,
    sha256: config.sha256.toLowerCase(),
    timeoutSec: config.timeoutSec,
    allowNetwork: config.allowNetwork,
  });
}

function resolveApprovalCwd(cwd: string | undefined): string {
  return path.resolve(cwd && cwd.trim().length > 0 ? cwd.trim() : process.cwd());
}

export interface CommandApprovalRequestStoreOptions {
  readonly now?: () => number;
  readonly onChange?: (view: CommandApprovalRequestView) => void;
}

/**
 * In-memory pending approval requests for `command` automation sources. The user reviews
 * the pinned script (path, sha256, preview) and confirms it in Mira; create/update then
 * consume the approved request once, bound to the exact `{ cwd, realPath, script, args,
 * sha256, timeoutSec, allowNetwork }` fingerprint, within COMMAND_APPROVAL_TTL_MS.
 */
export class CommandApprovalRequestStore {
  private readonly entries = new Map<string, CommandApprovalEntry>();
  private readonly now: () => number;
  private readonly onChange?: (view: CommandApprovalRequestView) => void;

  constructor(options: CommandApprovalRequestStoreOptions = {}) {
    this.now = options.now ?? (() => Date.now());
    this.onChange = options.onChange;
  }

  private prune(): void {
    const current = this.now();
    for (const [id, entry] of this.entries) {
      if (entry.expiresAt <= current) {
        this.entries.delete(id);
      }
    }
  }

  private view(entry: CommandApprovalEntry): CommandApprovalRequestView {
    return {
      approvalRequestId: entry.id,
      status: entry.expiresAt <= this.now() ? "expired" : entry.status,
      cwd: entry.cwd,
      realPath: entry.realPath,
      config: entry.config,
      scan: { ok: true },
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt,
    };
  }

  request(rawConfig: Record<string, unknown>, cwd: string | undefined): CommandApprovalRequestDetail {
    this.prune();
    const effectiveCwd = resolveApprovalCwd(cwd);
    const { config, realPath, bytes } = inspectCommandSourceConfig(rawConfig, effectiveCwd);
    const createdAt = this.now();
    const entry: CommandApprovalEntry = {
      id: `cmdapr_${crypto.randomBytes(16).toString("hex")}`,
      fingerprint: buildCommandApprovalFingerprint(config, realPath, effectiveCwd),
      cwd: effectiveCwd,
      realPath,
      config,
      createdAt,
      expiresAt: createdAt + COMMAND_APPROVAL_TTL_MS,
      status: "pending",
    };
    this.entries.set(entry.id, entry);
    const view = this.view(entry);
    this.onChange?.(view);
    const previewTruncated = bytes.length > MAX_COMMAND_APPROVAL_PREVIEW_BYTES;
    return {
      ...view,
      preview: (previewTruncated ? bytes.subarray(0, MAX_COMMAND_APPROVAL_PREVIEW_BYTES) : bytes).toString("utf8"),
      previewTruncated,
    };
  }

  get(id: string): CommandApprovalRequestView | undefined {
    this.prune();
    const entry = this.entries.get(id);
    return entry ? this.view(entry) : undefined;
  }

  /** Marks a pending request approved; confirming an approved request is a no-op. */
  confirm(id: string): CommandApprovalRequestView {
    this.prune();
    const entry = this.entries.get(id);
    if (!entry || entry.expiresAt <= this.now()) {
      throw new Error("Command source approval request is invalid or expired");
    }
    if (entry.status === "approved") return this.view(entry);
    entry.status = "approved";
    const view = this.view(entry);
    this.onChange?.(view);
    return view;
  }

  consume(
    id: unknown,
    rawConfig: Record<string, unknown>,
    cwd: string | undefined,
  ): CommandSourceConfig & { readonly sha256: string } {
    this.prune();
    if (typeof id !== "string" || !id.trim()) {
      throw new Error(
        'Creating or modifying a "command" automation source requires a confirmed approvalRequestId (automation.requestCommandApproval + automation.confirmCommandApproval)',
      );
    }
    const key = id.trim();
    const entry = this.entries.get(key);
    // Single-use: any consume attempt burns the request.
    this.entries.delete(key);
    if (!entry || entry.expiresAt <= this.now()) {
      throw new Error("Command source approval request is invalid or expired");
    }
    if (entry.status !== "approved") {
      throw new Error(`Command source approval request is not approved (status: ${entry.status})`);
    }
    const effectiveCwd = resolveApprovalCwd(cwd);
    const { config, realPath } = inspectCommandSourceConfig(rawConfig, effectiveCwd);
    if (entry.fingerprint !== buildCommandApprovalFingerprint(config, realPath, effectiveCwd)) {
      throw new Error(
        "Command source approval request does not match the requested script/args/sha256/cwd configuration",
      );
    }
    return config;
  }
}

export function buildMinimalCommandEnv(
  options?: { readonly bunBeBun?: boolean },
): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: "/tmp",
    TMPDIR: "/tmp",
    LANG: process.env.LANG ?? "en_US.UTF-8",
    LC_ALL: process.env.LC_ALL ?? "en_US.UTF-8",
    NO_COLOR: "1",
    ...(options?.bunBeBun ? { BUN_BE_BUN: "1" } : {}),
  };
}

export function buildMacOsReadOnlySandboxProfile(allowNetwork: boolean): string {
  const homeDir = os.homedir().replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const lines = [
    "(version 1)",
    "(allow default)",
    "(deny file-write*)",
    '(allow file-write* (literal "/dev/null"))',
    `(deny file-read* (subpath "${homeDir}/.ssh"))`,
    `(deny file-read* (subpath "${homeDir}/.aws"))`,
    `(deny file-read* (subpath "${homeDir}/.gnupg"))`,
    `(deny file-read* (subpath "${homeDir}/.mira"))`,
    `(deny file-read* (subpath "${homeDir}/.mira-dev"))`,
    `(deny file-read* (subpath "${homeDir}/Library/Keychains"))`,
    '(deny file-read* (subpath "/Library/Keychains"))',
  ];
  if (!allowNetwork) {
    lines.push("(deny network*)");
  }
  return lines.join("\n");
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function summarizeCommandStderr(
  raw: string,
  maxChars = MAX_COMMAND_SOURCE_STDERR_SUMMARY_CHARS,
): string | undefined {
  const normalized = raw.replace(/\r\n/g, "\n").trim();
  if (!normalized) return undefined;
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}

function appendStderrSummary(message: string, stderrSummary?: string): string {
  if (!stderrSummary) return message;
  return `${message} | stderr: ${stderrSummary}`;
}

/**
 * Parses JSONL stdout emitted by a `command` automation source.
 * Empty/whitespace-only stdout yields an empty item list (caller skips the run).
 * Any non-empty line that is not a valid `{ key, title, url?, data? }` JSON object throws.
 */
export function parseCommandSourceStdout(
  stdout: string,
  stderrSummary?: string,
): readonly AutomationSourceItem[] {
  if (!stdout.trim()) {
    return [];
  }
  const lines = stdout.split(/\r?\n/);
  const items: AutomationSourceItem[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]?.trim();
    if (!line) continue;
    const lineNo = i + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      throw new Error(
        appendStderrSummary(
          `Command source invalid JSON on stdout line ${lineNo}: ${reason}`,
          stderrSummary,
        ),
      );
    }
    if (!isPlainRecord(parsed)) {
      throw new Error(
        appendStderrSummary(
          `Command source stdout line ${lineNo} must be a JSON object with { key, title, data? }`,
          stderrSummary,
        ),
      );
    }
    const key = typeof parsed.key === "string" ? parsed.key.trim() : "";
    const title = typeof parsed.title === "string" ? parsed.title.trim() : "";
    if (!key || !title) {
      throw new Error(
        appendStderrSummary(
          `Command source stdout line ${lineNo} requires non-empty string "key" and "title"`,
          stderrSummary,
        ),
      );
    }
    let url: string | undefined;
    if (parsed.url !== undefined) {
      if (typeof parsed.url !== "string") {
        throw new Error(
          appendStderrSummary(
            `Command source stdout line ${lineNo} field "url" must be a string`,
            stderrSummary,
          ),
        );
      }
      if (parsed.url.trim()) {
        url = parsed.url.trim();
      }
    }
    let data: Record<string, unknown> = {};
    if (parsed.data !== undefined) {
      if (!isPlainRecord(parsed.data)) {
        throw new Error(
          appendStderrSummary(
            `Command source stdout line ${lineNo} field "data" must be a JSON object`,
            stderrSummary,
          ),
        );
      }
      data = parsed.data;
    }
    items.push({
      key,
      title,
      ...(url ? { url } : {}),
      data,
    });
  }
  return items;
}

function killChildProcessTree(pid: number | undefined, sig: NodeJS.Signals): void {
  if (!pid) return;
  try {
    killProcessGroup(pid, sig);
    return;
  } catch {
    // Fall back to direct pid kill if process group no longer exists
  }
  try {
    process.kill(pid, sig);
  } catch {
    // Process already exited
  }
}

/** Message shared by every refusal of a source that cannot run here; the desktop app matches its prefix. */
export function sourceUnavailableMessage(reason: string): string {
  return `This trigger source is not available on this system: ${reason}`;
}

const COMMAND_SOURCE_UNAVAILABLE_REASON =
  "scripts run only on macOS, because this system has no sandbox to keep them read-only and offline";

export interface CommandAutomationSourceOptions {
  readonly maxStdoutBytes?: number;
  readonly maxStderrBytes?: number;
  /** Defaults to `process.platform`; only macOS has a sandbox for scripts. */
  readonly platform?: NodeJS.Platform;
  /** Tests only: run scripts without a sandbox where none exists. Production must never set it. */
  readonly allowUnsandboxed?: boolean;
}

export function createCommandAutomationSource(
  options: CommandAutomationSourceOptions = {},
): AutomationSourceContribution {
  const maxStdoutBytes = options.maxStdoutBytes ?? MAX_COMMAND_SOURCE_STDOUT_BYTES;
  const maxStderrBytes = options.maxStderrBytes ?? MAX_COMMAND_SOURCE_STDERR_BYTES;
  const useSandbox = (options.platform ?? process.platform) === "darwin";
  const unavailableReason =
    useSandbox || options.allowUnsandboxed ? undefined : COMMAND_SOURCE_UNAVAILABLE_REASON;

  return {
    id: COMMAND_AUTOMATION_SOURCE_ID,
    title: "脚本输出",
    description:
      "在只读沙箱中执行已锁定 SHA-256 的脚本（无 Shell）：退出码 0 且无输出时跳过；stdout 每行 JSON {key,title,data} 触发后续动作并自动去重",
    scope: "project",
    configSchema: commandSourceConfigSchema,
    ...(unavailableReason ? { unavailableReason } : {}),
    async poll({ config, cwd, signal }) {
      if (unavailableReason) {
        throw new Error(sourceUnavailableMessage(unavailableReason));
      }
      if (signal.aborted) {
        throw new Error("Command source poll aborted");
      }
      const cfg = commandSourceConfigSchema.parse(config ?? {});
      if (!cfg.sha256) {
        throw new Error(
          "Command source requires a locked sha256 digest; re-save the automation to approve the script",
        );
      }

      const effectiveCwd = cwd && cwd.trim().length > 0 ? cwd.trim() : process.cwd();
      const { realPath, bytes, sha256 } = resolveAndReadCommandScript(cfg.script, effectiveCwd);
      if (sha256 !== cfg.sha256.toLowerCase()) {
        throw new Error(
          `Command source script sha256 mismatch for "${cfg.script}" (expected ${cfg.sha256.toLowerCase()}, actual ${sha256}); script was modified after approval`,
        );
      }

      const scan = scanCommandSourceScript(bytes.toString("utf8"));
      if (!scan.ok && scan.matchedRule) {
        throw new Error(
          `Command source script blocked by danger scan [${scan.matchedRule.id}]: ${scan.matchedRule.label}`,
        );
      }

      const direct = resolveDirectInvocation(realPath, cfg.args);
      const spawnBin = useSandbox ? "/usr/bin/sandbox-exec" : direct.bin;
      const spawnArgs = useSandbox
        ? ["-p", buildMacOsReadOnlySandboxProfile(cfg.allowNetwork), "--", direct.bin, ...direct.argv]
        : [...direct.argv];
      const timeoutMs = cfg.timeoutSec * 1000;

      return await new Promise((resolve, reject) => {
        const child = spawn(spawnBin, spawnArgs, {
          cwd: effectiveCwd,
          shell: false,
          detached: process.platform !== "win32",
          stdio: ["ignore", "pipe", "pipe"],
          env: buildMinimalCommandEnv({ bunBeBun: direct.bunBeBun }),
        });

        const stdoutChunks: Buffer[] = [];
        const stderrChunks: Buffer[] = [];
        let stdoutBytes = 0;
        let stderrBytes = 0;
        let settled = false;
        let killTimer: ReturnType<typeof setTimeout> | undefined;

        const readStderrSummary = () =>
          summarizeCommandStderr(Buffer.concat(stderrChunks).toString("utf8"));

        const terminateChild = () => {
          killChildProcessTree(child.pid, "SIGTERM");
          killTimer = setTimeout(() => {
            killChildProcessTree(child.pid, "SIGKILL");
          }, 1000);
          if (typeof killTimer.unref === "function") {
            killTimer.unref();
          }
        };

        const cleanup = () => {
          clearTimeout(timeoutTimer);
          if (killTimer !== undefined) {
            clearTimeout(killTimer);
            killTimer = undefined;
          }
          signal.removeEventListener("abort", onAbort);
        };

        const fail = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(err);
        };

        const onAbort = () => {
          terminateChild();
          fail(
            new Error(
              appendStderrSummary("Command source poll aborted", readStderrSummary()),
            ),
          );
        };

        signal.addEventListener("abort", onAbort, { once: true });

        const timeoutTimer = setTimeout(() => {
          terminateChild();
          fail(
            new Error(
              appendStderrSummary(
                `Command source timed out after ${cfg.timeoutSec}s`,
                readStderrSummary(),
              ),
            ),
          );
        }, timeoutMs);
        if (typeof timeoutTimer.unref === "function") {
          timeoutTimer.unref();
        }

        child.stdout.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          stdoutBytes += buf.length;
          if (stdoutBytes > maxStdoutBytes) {
            terminateChild();
            fail(
              new Error(
                appendStderrSummary(
                  `Command source stdout exceeded limit (${maxStdoutBytes} bytes)`,
                  readStderrSummary(),
                ),
              ),
            );
            return;
          }
          stdoutChunks.push(buf);
        });

        child.stderr.on("data", (chunk: Buffer | string) => {
          if (stderrBytes >= maxStderrBytes) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          const remaining = maxStderrBytes - stderrBytes;
          const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          stderrChunks.push(slice);
          stderrBytes += slice.length;
        });

        child.once("error", (err) => {
          fail(new Error(`Command source failed to spawn: ${err.message}`));
        });

        child.once("close", (code, termSignal) => {
          if (settled) return;
          settled = true;
          cleanup();
          const stderrSummary = readStderrSummary();
          if (code !== 0) {
            const base =
              code !== null
                ? `Command source exited with code ${code}`
                : `Command source terminated by signal ${termSignal ?? "unknown"}`;
            reject(new Error(appendStderrSummary(base, stderrSummary)));
            return;
          }
          try {
            const stdoutText = Buffer.concat(stdoutChunks).toString("utf8");
            const items = parseCommandSourceStdout(stdoutText, stderrSummary);
            resolve({ items });
          } catch (err) {
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      });
    },
  };
}

export function registerBuiltinAutomationSources(kernel: Kernel): void {
  const existing = kernel.contributions.getAll<AutomationSourceContribution>(
    AUTOMATION_SOURCE_CONTRIBUTION_POINT,
  );
  if (!existing.some((s) => s.id === COMMAND_AUTOMATION_SOURCE_ID)) {
    kernel.contributions.add(
      AUTOMATION_SOURCE_CONTRIBUTION_POINT,
      createCommandAutomationSource(),
      "core",
    );
  }
}
