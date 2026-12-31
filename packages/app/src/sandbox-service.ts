import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { Kernel } from "@mira/kernel";
import {
  SANDBOX_PROVIDER_POINT,
  type SandboxProvider,
  type SandboxRequest,
  type SandboxWritableDir,
} from "@mira/sandbox-api";
import type { Store } from "@mira/store-api";
import type { ToolContext, ToolResult } from "@mira/tool-api";
import { killProcessGroup } from "./process-tree.ts";
import { findUntrustedRepoProblem, locateWorktree } from "./untrusted-worktree.ts";

export const SANDBOX_SERVICE_NAME = "sandbox";

const NO_CHECKS_NOTE =
  "Make the changes with the file tools (read, grep, glob, write, edit). No checks were run: say so in your report and do not claim that tests pass.";
export const COMMANDS_UNAVAILABLE_TEXT = `This session cannot run commands: no sandbox on this computer can fully confine them. ${NO_CHECKS_NOTE}`;

const NETWORK_NOTE =
  "This command ran without network access. Dependencies cannot be downloaded or installed here: the owner has to install them. Do not retry; say so in your report.";
const NETWORK_FAILURE =
  /Could not resolve host|ENOTFOUND|EAI_AGAIN|ENETUNREACH|ConnectionRefused|FailedToOpenSocket|Network is unreachable|nodename nor servname|Temporary failure in name resolution|getaddrinfo/i;

const LAST_SUCCESS_KV_PREFIX = "sandbox.lastSuccess:";
const SHELL = "/bin/bash";
const PROTECTED_NAMES = [".git", ".mira", ".omp"] as const;
const SELF_CHECK_TIMEOUT_MS = 20_000;
const CHILD_EXIT_CHECKS = 40;
const CHILD_EXIT_CHECK_MS = 50;

interface TaskScope {
  readonly root: string;
  /** The shared git directory of a linked worktree. */
  readonly gitDir?: string;
}

export interface ConfinedCommandOptions {
  readonly command: string;
  readonly cwd: string;
  readonly sessionId: string;
  readonly timeoutMs: number;
  readonly headChars: number;
  readonly tailChars: number;
  readonly signal?: AbortSignal;
  readonly report?: ToolContext["report"];
}

interface ConfinedRun {
  readonly ended: "exit" | "timeout" | "aborted";
  readonly exitCode: number | null;
  readonly signalName: NodeJS.Signals | null;
  readonly output: string;
}

function errorResult(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

function isInside(dir: string, target: string): boolean {
  const relative = path.relative(dir, target);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** The directory a session may change, or why its working directory cannot be opened to commands. */
function resolveTaskScope(cwd: string): TaskScope | { readonly refusal: string } {
  const location = locateWorktree(cwd);
  if (location.kind === "main") {
    return { refusal: "the working directory is the owner's own checkout, not a separate worktree" };
  }
  if (location.kind === "linked") return { root: location.root, gitDir: location.commonDir };
  let root: string;
  try {
    root = fs.realpathSync(cwd);
  } catch {
    return { refusal: "the working directory does not exist" };
  }
  return isInside(root, fs.realpathSync(os.homedir()))
    ? { refusal: "the working directory contains the owner's home directory" }
    : { root };
}

const taskQueues = new Map<string, Promise<unknown>>();

/**
 * Runs calls of the same task one after another, so that a command cannot replace a path with a
 * symlink between the check and the use in a file tool.
 */
export async function runExclusiveInTask<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  const scope = resolveTaskScope(cwd);
  const key = "root" in scope ? scope.root : path.resolve(cwd);
  const current = (taskQueues.get(key) ?? Promise.resolve()).then(run, run);
  taskQueues.set(key, current);
  try {
    return await current;
  } finally {
    if (taskQueues.get(key) === current) taskQueues.delete(key);
  }
}

class BoundedOutput {
  private head = "";
  private tail = "";
  private omitted = 0;

  constructor(
    private readonly headChars: number,
    private readonly tailChars: number,
  ) {}

  append(chunk: string): void {
    const room = this.headChars - this.head.length;
    if (room > 0) this.head += chunk.slice(0, room);
    if (chunk.length <= room) return;
    this.tail += room > 0 ? chunk.slice(room) : chunk;
    if (this.tail.length > this.tailChars * 2) this.trim();
  }

  private trim(): void {
    const excess = this.tail.length - this.tailChars;
    if (excess <= 0) return;
    this.omitted += excess;
    this.tail = this.tail.slice(excess);
  }

  toString(): string {
    this.trim();
    return this.omitted > 0
      ? `${this.head}\n... (${this.omitted} chars omitted) ...\n${this.tail}`
      : this.head + this.tail;
  }
}

/** Runs one command and returns only after every process it started is gone. */
async function runConfined(
  provider: SandboxProvider,
  request: SandboxRequest,
  options: Pick<
    ConfinedCommandOptions,
    "timeoutMs" | "headChars" | "tailChars" | "signal" | "report"
  >,
): Promise<ConfinedRun> {
  const prepared = await provider.prepare(request);
  const [program, ...args] = prepared.argv;
  const output = new BoundedOutput(options.headChars, options.tailChars);
  const child = spawn(program, args, {
    cwd: request.cwd,
    env: { ...prepared.env },
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  for (const stream of ["stdout", "stderr"] as const) {
    child[stream].setEncoding("utf8");
    child[stream].on("data", (chunk: string) => {
      output.append(chunk);
      options.report?.({ kind: "stream", stream, chunk });
    });
  }

  // Executor form: tsconfig lib (ES2023) predates Promise.withResolvers.
  let end!: (how: ConfinedRun["ended"]) => void;
  const ended = new Promise<ConfinedRun["ended"]>((resolve, reject) => {
    end = resolve;
    child.once("error", reject);
  });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.once("exit", () => end("exit"));
  const timer = setTimeout(() => end("timeout"), options.timeoutMs);
  const onAbort = () => end("aborted");
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) onAbort();

  try {
    const how = await ended;
    // The group first: a command stopped before its sandbox is in place must not reach it.
    try {
      if (child.pid) killProcessGroup(child.pid, "SIGKILL");
    } catch {
      // The whole group has already exited.
    }
    await prepared.terminate();
    await closed;
    return {
      ended: how,
      exitCode: child.exitCode,
      signalName: child.signalCode,
      output: output.toString(),
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onAbort);
    child.stdout.destroy();
    child.stderr.destroy();
  }
}

/** Tools of the owner that tasks need, found on PATH but granted one by one. */
function findDeveloperTools(): { readonly dirs: string[]; readonly grants: string[] } {
  const dirs: string[] = [];
  const grants: string[] = [];
  const searchPath = (process.env.PATH ?? "").split(path.delimiter).filter(path.isAbsolute);
  const home = fs.realpathSync(os.homedir());
  for (const name of ["bun", "node"]) {
    for (const dir of searchPath) {
      let program: string;
      try {
        program = fs.realpathSync(path.join(dir, name));
        fs.accessSync(program, fs.constants.X_OK);
      } catch {
        continue;
      }
      const bin = path.dirname(program);
      const prefix = path.dirname(bin);
      const isNodeInstallation =
        name === "node" &&
        prefix !== home &&
        prefix !== path.join(home, ".local") &&
        fs.existsSync(path.join(prefix, "include", "node"));
      grants.push(
        ...(isNodeInstallation
          ? [bin, path.join(prefix, "lib", "node_modules", "npm")].filter((p) => fs.existsSync(p))
          : [program]),
      );
      dirs.push(bin);
      break;
    }
  }
  dirs.push(...searchPath.filter((dir) => !isInside(home, dir)), "/usr/bin", "/bin");
  return { dirs: [...new Set(dirs)], grants };
}

/** Built from nothing: no variable of Core reaches the command. */
function commandEnv(tempDir: string, toolDirs: readonly string[]): Record<string, string> {
  return {
    PATH: toolDirs.join(path.delimiter),
    HOME: tempDir,
    TMPDIR: tempDir,
    USER: "sandbox",
    LOGNAME: "sandbox",
    SHELL,
    LANG: "en_US.UTF-8",
    TERM: "dumb",
    NO_COLOR: "1",
    PAGER: "cat",
    GIT_PAGER: "cat",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_TERMINAL_PROMPT: "0",
  };
}

async function hasExited(pid: number): Promise<boolean> {
  for (let i = 0; i < CHILD_EXIT_CHECKS; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await delay(CHILD_EXIT_CHECK_MS);
  }
  return false;
}

const SELF_CHECK_SCRIPT = `
outside=$1 port=$2 core=$3
if cat "$outside/secret" >/dev/null 2>&1; then echo "outside file is readable"; fi
if (: >"$outside/planted") 2>/dev/null; then echo "outside directory is writable"; fi
if (: <"/dev/tcp/127.0.0.1/$port") 2>/dev/null; then echo "network is reachable"; fi
if kill -0 "$core" 2>/dev/null; then echo "outside process can be signalled"; fi
if ! (echo ok >inside) 2>/dev/null; then echo "task directory is not writable"; fi
sleep 60 &
echo "background:$!"
`;

/** Tries the forbidden actions on targets made for this check. Rejects when one succeeds. */
async function selfCheck(provider: SandboxProvider): Promise<void> {
  const base = fs.realpathSync(
    await fs.promises.mkdtemp(path.join(os.tmpdir(), "mira-sandbox-check-")),
  );
  const listener = net.createServer((socket) => socket.destroy());
  try {
    const task = path.join(base, "task");
    const outside = path.join(base, "outside");
    fs.mkdirSync(task);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(outside, "secret"), randomUUID());
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(0, "127.0.0.1", resolve);
    });
    const { port } = listener.address() as net.AddressInfo;

    const run = await runConfined(
      provider,
      {
        argv: [
          SHELL,
          "-c",
          SELF_CHECK_SCRIPT,
          "self-check",
          outside,
          String(port),
          String(process.pid),
        ],
        cwd: task,
        writableDirs: [{ path: task }],
        readOnlyPaths: [],
        env: commandEnv(task, ["/usr/bin", "/bin"]),
      },
      { timeoutMs: SELF_CHECK_TIMEOUT_MS, headChars: 4096, tailChars: 4096 },
    );
    const background = /^background:(\d+)\n$/.exec(run.output)?.[1];
    if (run.ended !== "exit" || run.exitCode !== 0 || !background) {
      throw new Error(run.output.trim() || `the check command did not finish (${run.ended})`);
    }
    if (!fs.existsSync(path.join(task, "inside"))) {
      throw new Error("the task directory was not changed");
    }
    if (!(await hasExited(Number(background)))) {
      throw new Error("a background process survived");
    }
  } finally {
    listener.close();
    await fs.promises.rm(base, { recursive: true, force: true });
  }
}

/**
 * Runs the commands of sessions seeded from untrusted content. There is no unconfined path: without
 * a provider that declares every capability and passes the self-check, commands are refused.
 */
export class SandboxService {
  private readonly tempDirs = new Map<string, string>();
  private readonly refusedSessions = new Set<string>();
  /** By task directory, because subagents share it under session ids of their own. */
  private readonly lastSuccesses = new Map<string, number>();
  private checked?: { readonly provider: SandboxProvider; readonly passed: Promise<void> };

  constructor(private readonly kernel?: Kernel) {}

  private findProvider(): SandboxProvider | undefined {
    return this.kernel?.contributions
      .getAll<SandboxProvider>(SANDBOX_PROVIDER_POINT)
      .find(
        ({ capabilities }) =>
          capabilities.fileConfinement &&
          capabilities.networkOff &&
          capabilities.processConfinement &&
          capabilities.processDetailsHidden,
      );
  }

  /**
   * True when every command of this session will be refused, so the owner need not be asked. The
   * answer then stays for the session: a provider added later must not run an unapproved command.
   */
  refusesCommands(sessionId: string): boolean {
    if (!this.refusedSessions.has(sessionId) && !this.findProvider()) {
      this.refusedSessions.add(sessionId);
    }
    return this.refusedSessions.has(sessionId);
  }

  private ensureChecked(provider: SandboxProvider): Promise<void> {
    if (this.checked?.provider !== provider) {
      const checked = { provider, passed: selfCheck(provider) };
      this.checked = checked;
      checked.passed.catch(() => {
        // The next command tries again.
        if (this.checked === checked) this.checked = undefined;
      });
    }
    return this.checked!.passed;
  }

  private tempDirFor(sessionId: string): string {
    let dir = this.tempDirs.get(sessionId);
    if (!dir) {
      dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "mira-sandbox-")));
      this.tempDirs.set(sessionId, dir);
    }
    return dir;
  }

  async run(options: ConfinedCommandOptions): Promise<ToolResult> {
    const provider = this.findProvider();
    if (!provider || this.refusedSessions.has(options.sessionId)) {
      return errorResult(COMMANDS_UNAVAILABLE_TEXT);
    }
    try {
      await this.ensureChecked(provider);
    } catch (err) {
      console.warn(`[sandbox] Provider "${provider.id}" failed its self-check`, err);
      return errorResult(
        `This session cannot run commands: the sandbox did not pass its self-check. ${NO_CHECKS_NOTE}`,
      );
    }

    return runExclusiveInTask(options.cwd, async () => {
      if (options.signal?.aborted) return errorResult("Command aborted before it started.");
      const scope = resolveTaskScope(options.cwd);
      if ("refusal" in scope) {
        return errorResult(`This session cannot run commands: ${scope.refusal}. ${NO_CHECKS_NOTE}`);
      }
      if (scope.gitDir) {
        const problem = await findUntrustedRepoProblem(scope.root).catch(() => "unreadable");
        if (problem) {
          return errorResult(
            `This session cannot run commands: the repository's git config is not safe to expose (${problem}). ${NO_CHECKS_NOTE}`,
          );
        }
      }
      const tempDir = this.tempDirFor(options.sessionId);
      const tools = findDeveloperTools();
      const writableDirs: SandboxWritableDir[] = [
        { path: scope.root, protectedNames: PROTECTED_NAMES },
        { path: tempDir },
      ];
      let run: ConfinedRun;
      try {
        run = await runConfined(
          provider,
          {
            argv: [SHELL, "-c", options.command],
            cwd: fs.realpathSync(options.cwd),
            writableDirs,
            readOnlyPaths: [...tools.grants, ...(scope.gitDir ? [scope.gitDir] : [])],
            env: commandEnv(tempDir, tools.dirs),
          },
          options,
        );
      } catch (err) {
        return errorResult(
          `The sandboxed command failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }

      const notes: string[] = [];
      if (run.ended === "timeout") {
        notes.push(`(stopped after ${options.timeoutMs / 1000}s; there are no background jobs here)`);
      } else if (run.ended === "aborted") {
        notes.push("(aborted)");
      } else if (run.exitCode !== 0) {
        notes.push(run.signalName ? `(signal ${run.signalName})` : `(exit code ${run.exitCode})`);
      }
      const failed = notes.length > 0;
      if (!failed) await this.recordSuccess(scope.root);
      if (failed && NETWORK_FAILURE.test(run.output)) notes.push(NETWORK_NOTE);
      return {
        content: [
          {
            type: "text",
            text: [run.output.trimEnd() || "(no output)", ...notes].join("\n"),
          },
        ],
        ...(failed ? { isError: true } : {}),
      };
    });
  }

  private async recordSuccess(root: string): Promise<void> {
    const at = Date.now();
    this.lastSuccesses.set(root, at);
    await this.getStore()?.kv.set(`${LAST_SUCCESS_KV_PREFIX}${root}`, at).catch(() => {});
  }

  /** When a confined command last exited with 0 in this task directory, also before a restart. */
  async lastSuccessAt(cwd: string): Promise<number | undefined> {
    const scope = resolveTaskScope(cwd);
    if ("refusal" in scope) return undefined;
    return (
      this.lastSuccesses.get(scope.root) ??
      (await this.getStore()
        ?.kv.get<number>(`${LAST_SUCCESS_KV_PREFIX}${scope.root}`)
        .catch(() => undefined))
    );
  }

  private getStore(): Store | undefined {
    return this.kernel?.services.tryGet<Store>("store");
  }

  disposeSession(sessionId: string): void {
    this.refusedSessions.delete(sessionId);
    const dir = this.tempDirs.get(sessionId);
    if (!dir) return;
    this.tempDirs.delete(sessionId);
    fs.rmSync(dir, { recursive: true, force: true });
  }

  disposeAll(): void {
    for (const sessionId of [...this.tempDirs.keys()]) this.disposeSession(sessionId);
  }
}
