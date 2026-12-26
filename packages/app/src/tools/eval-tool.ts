import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from "node:child_process";
import * as crypto from "node:crypto";
import * as readline from "node:readline";
import type { Kernel } from "@mira/kernel";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProgress,
  type ToolProgressStep,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { defaultOutputSpillStore } from "./spill-store.ts";
import { killProcessGroup } from "../process-tree.ts";
import { shellSpecForKernel } from "../shell.ts";

export const CORE_EVAL_TOOL_PROVIDER_ID = "mira.core.eval";
export const DEFAULT_EVAL_TIMEOUT_SEC = 60;
export const MAX_EVAL_TIMEOUT_SEC = 600;
const EVENT_PREFIX = "__MIRA_EVAL_EVT__:";

export const EVAL_TOOL_DEFINITION: ToolDefinition = {
  name: "eval",
  description:
    "Run code in a persistent workspace Python or Bun (JS/TS) kernel (helpers: `sh(cmd, timeout, label)`, `step(label, fn)`).",
  inputSchema: {
    type: "object",
    required: ["code"],
    properties: {
      code: { type: "string" },
      lang: {
        type: "string",
        enum: ["python", "bun", "js", "ts"],
        description: 'Default "bun".',
      },
      title: { type: "string" },
      timeout: {
        type: "number",
        description: `Timeout in seconds (default ${DEFAULT_EVAL_TIMEOUT_SEC}, max ${MAX_EVAL_TIMEOUT_SEC}).`,
      },
      reset: { type: "boolean" },
    },
  },
  annotations: {
    title: "Execute",
    readOnlyHint: false,
  },
  toolClass: "exec",
};

const PYTHON_KERNEL_SCRIPT = String.raw`
import json, os, subprocess, sys, time, traceback, contextlib

PREFIX = "${EVENT_PREFIX}"
_state = {"steps": [], "depth": 0, "seq": 0}
_ns = {}

def _emit(payload):
    sys.__stdout__.write(PREFIX + json.dumps(payload, ensure_ascii=False) + "\n")
    sys.__stdout__.flush()

def _report_steps(current=None):
    _emit({"type": "progress", "progress": {"kind": "steps", "steps": list(_state["steps"]), "current": current}})

def sh(cmd, timeout=None, label=None):
    _state["seq"] += 1
    sid = f"s{_state['seq']}"
    timeout_ms = int(timeout * 1000) if timeout is not None else None
    step_obj = {
        "id": sid,
        "label": str(label) if label else str(cmd),
        "status": "running",
        "depth": _state["depth"],
    }
    if timeout_ms is not None:
        step_obj["timeoutMs"] = timeout_ms
    _state["steps"].append(step_obj)
    _report_steps(sid)
    t0 = time.monotonic()
    try:
        spec_json = os.environ.get("MIRA_SHELL_SPEC")
        if spec_json:
            spec = json.loads(spec_json)
            env = dict(os.environ)
            env[spec["commandEnv"]] = str(cmd) + spec["suffix"]
            proc = subprocess.Popen(
                [spec["file"]] + spec["args"],
                env=env,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                encoding="utf-8",
                errors="replace",
            )
        else:
            proc = subprocess.Popen(
                cmd,
                shell=True,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
        out, err = proc.communicate(timeout=timeout)
        elapsed_ms = int((time.monotonic() - t0) * 1000)
        if out:
            _emit({"type": "progress", "progress": {"kind": "stream", "stream": "stdout", "chunk": out}})
        if err:
            _emit({"type": "progress", "progress": {"kind": "stream", "stream": "stderr", "chunk": err}})
        if proc.returncode != 0:
            step_obj["status"] = "error"
            step_obj["elapsedMs"] = elapsed_ms
            _report_steps(None)
            raise RuntimeError(f"Command failed (exit {proc.returncode}): {cmd}\n{err or out}")
        step_obj["status"] = "ok"
        step_obj["elapsedMs"] = elapsed_ms
        _report_steps(None)
        return out
    except subprocess.TimeoutExpired:
        if os.name == "nt":
            subprocess.run(["taskkill", "/T", "/F", "/PID", str(proc.pid)], capture_output=True)
        proc.kill()
        proc.communicate()
        step_obj["status"] = "error"
        step_obj["elapsedMs"] = int((time.monotonic() - t0) * 1000)
        _report_steps(None)
        raise TimeoutError(f"Command timed out after {timeout}s: {cmd}")
    except Exception:
        if step_obj["status"] == "running":
            step_obj["status"] = "error"
            step_obj["elapsedMs"] = int((time.monotonic() - t0) * 1000)
            _report_steps(None)
        raise

@contextlib.contextmanager
def step(label):
    _state["seq"] += 1
    sid = f"s{_state['seq']}"
    step_obj = {"id": sid, "label": str(label), "status": "running", "depth": _state["depth"]}
    _state["steps"].append(step_obj)
    _state["depth"] += 1
    _report_steps(sid)
    t0 = time.monotonic()
    try:
        yield sid
        step_obj["status"] = "ok"
        step_obj["elapsedMs"] = int((time.monotonic() - t0) * 1000)
    except Exception:
        step_obj["status"] = "error"
        step_obj["elapsedMs"] = int((time.monotonic() - t0) * 1000)
        raise
    finally:
        _state["depth"] = max(0, _state["depth"] - 1)
        _report_steps(None)

class _StreamWriter:
    def __init__(self, stream_name, buf):
        self.stream_name = stream_name
        self.buf = buf
    def write(self, data):
        if data:
            self.buf.append(data)
            _emit({"type": "progress", "progress": {"kind": "stream", "stream": self.stream_name, "chunk": data}})
        return len(data)
    def flush(self):
        pass

_ns["sh"] = sh
_ns["step"] = step
_emit({"type": "ready"})

for raw_line in sys.stdin:
    raw_line = raw_line.strip()
    if not raw_line:
        continue
    req = json.loads(raw_line)
    req_id = req["id"]
    code = req["code"]
    cwd = req.get("cwd")
    if cwd and os.path.isdir(cwd):
        os.chdir(cwd)
    _state["steps"] = []
    _state["depth"] = 0
    _state["seq"] = 0
    out_buf = []
    err_buf = []
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout = _StreamWriter("stdout", out_buf)
    sys.stderr = _StreamWriter("stderr", err_buf)
    err_msg = None
    try:
        compiled = compile(code, "<eval>", "exec")
        exec(compiled, _ns, _ns)
    except (Exception, SystemExit):
        err_msg = traceback.format_exc()
    finally:
        sys.stdout, sys.stderr = old_out, old_err
    _emit({
        "type": "done",
        "id": req_id,
        "stdout": "".join(out_buf),
        "stderr": "".join(err_buf),
        "error": err_msg,
        "steps": list(_state["steps"]),
    })
`;

const BUN_KERNEL_SCRIPT = String.raw`
import { spawnSync } from "node:child_process";
import * as readline from "node:readline";

const PREFIX = "${EVENT_PREFIX}";
const rawWrite = process.stdout.write.bind(process.stdout);
const state = { steps: [], depth: 0, seq: 0 };
const persistentScope = {};

function emit(payload) {
  rawWrite(PREFIX + JSON.stringify(payload) + "\n");
}

function reportSteps(current) {
  emit({
    type: "progress",
    progress: {
      kind: "steps",
      steps: state.steps.map((s) => ({ ...s })),
      ...(current ? { current } : {}),
    },
  });
}

// Windows: spawnSync's own timeout would only kill PowerShell, so a supervisor
// process kills the whole tree while the parent is still alive.
const SUPERVISOR = 'const {spawn,spawnSync}=require("node:child_process");' +
  'const job=JSON.parse(process.env.MIRA_SH_JOB);delete process.env.MIRA_SH_JOB;' +
  'const child=spawn(job.file,job.args,{stdio:"inherit"});let timedOut=false;' +
  'if(job.timeoutMs!==null)setTimeout(()=>{timedOut=true;spawnSync("taskkill",["/T","/F","/PID",String(child.pid)])},job.timeoutMs).unref();' +
  'child.on("exit",(code)=>process.exit(timedOut?124:code??1));';

function runShell(cmd, timeoutMs) {
  const spec = process.env.MIRA_SHELL_SPEC ? JSON.parse(process.env.MIRA_SHELL_SPEC) : null;
  if (!spec) {
    return spawnSync("/bin/sh", ["-c", cmd], {
      encoding: "utf8",
      ...(timeoutMs !== undefined ? { timeout: timeoutMs } : {}),
    });
  }
  const res = spawnSync(process.execPath, ["-e", SUPERVISOR], {
    encoding: "utf8",
    env: {
      ...process.env,
      [spec.commandEnv]: cmd + spec.suffix,
      MIRA_SH_JOB: JSON.stringify({ file: spec.file, args: spec.args, timeoutMs: timeoutMs ?? null }),
    },
  });
  if (timeoutMs !== undefined && res.status === 124) {
    res.error = new Error("Command timed out after " + timeoutMs + "ms: " + cmd);
  }
  return res;
}

function sh(cmd, timeoutSec, label) {
  state.seq += 1;
  const sid = "s" + state.seq;
  const timeoutMs = typeof timeoutSec === "number" ? Math.round(timeoutSec * 1000) : undefined;
  const stepObj = {
    id: sid,
    label: label ? String(label) : String(cmd),
    status: "running",
    depth: state.depth,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
  state.steps.push(stepObj);
  reportSteps(sid);
  const t0 = Date.now();
  const res = runShell(String(cmd), timeoutMs);
  const elapsedMs = Date.now() - t0;
  if (res.stdout) {
    emit({ type: "progress", progress: { kind: "stream", stream: "stdout", chunk: res.stdout } });
  }
  if (res.stderr) {
    emit({ type: "progress", progress: { kind: "stream", stream: "stderr", chunk: res.stderr } });
  }
  if (res.error) {
    stepObj.status = "error";
    stepObj.elapsedMs = elapsedMs;
    reportSteps(undefined);
    throw res.error;
  }
  if (res.status !== 0) {
    stepObj.status = "error";
    stepObj.elapsedMs = elapsedMs;
    reportSteps(undefined);
    throw new Error("Command failed (exit " + res.status + "): " + cmd + "\n" + (res.stderr || res.stdout || ""));
  }
  stepObj.status = "ok";
  stepObj.elapsedMs = elapsedMs;
  reportSteps(undefined);
  return res.stdout || "";
}

async function step(label, fn) {
  state.seq += 1;
  const sid = "s" + state.seq;
  const stepObj = {
    id: sid,
    label: String(label),
    status: "running",
    depth: state.depth,
  };
  state.steps.push(stepObj);
  state.depth += 1;
  reportSteps(sid);
  const t0 = Date.now();
  try {
    const val = await fn();
    stepObj.status = "ok";
    stepObj.elapsedMs = Date.now() - t0;
    return val;
  } catch (err) {
    stepObj.status = "error";
    stepObj.elapsedMs = Date.now() - t0;
    throw err;
  } finally {
    state.depth = Math.max(0, state.depth - 1);
    reportSteps(undefined);
  }
}

const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
emit({ type: "ready" });

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const req = JSON.parse(trimmed);
  if (req.cwd) {
    try { process.chdir(req.cwd); } catch {}
  }
  state.steps = [];
  state.depth = 0;
  state.seq = 0;
  const outBuf = [];
  const errBuf = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args) => {
    const chunk = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") + "\n";
    outBuf.push(chunk);
    emit({ type: "progress", progress: { kind: "stream", stream: "stdout", chunk } });
  };
  console.error = (...args) => {
    const chunk = args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ") + "\n";
    errBuf.push(chunk);
    emit({ type: "progress", progress: { kind: "stream", stream: "stderr", chunk } });
  };
  let errorMsg = null;
  let returnVal;
  try {
    const fn = new AsyncFunction("sh", "step", "state", req.code);
    returnVal = await fn(sh, step, persistentScope);
    if (returnVal !== undefined) {
      const repr = typeof returnVal === "string" ? returnVal : JSON.stringify(returnVal, null, 2);
      outBuf.push(repr + "\n");
      emit({ type: "progress", progress: { kind: "stream", stream: "stdout", chunk: repr + "\n" } });
    }
  } catch (err) {
    errorMsg = err instanceof Error ? (err.stack || err.message) : String(err);
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
  emit({
    type: "done",
    id: req.id,
    stdout: outBuf.join(""),
    stderr: errBuf.join(""),
    error: errorMsg,
    steps: state.steps.map((s) => ({ ...s })),
  });
}
`;

export type EvalLang = "python" | "bun";

const availableInterpreters = new Map<string, boolean>();

export function wrapSpawnError(err: Error, cmd: string, lang: EvalLang): Error {
  if ((err as NodeJS.ErrnoException).code === "ENOENT") {
    const altLang = lang === "python" ? "bun" : "python";
    return new Error(
      `eval: 未找到 ${cmd} 解释器（${lang} 内核需要 ${cmd} 在 PATH 中）。请安装 ${cmd}，或改用 lang: "${altLang}" 内核。`,
    );
  }
  return err;
}

interface PendingEvalCell {
  readonly id: string;
  readonly resolve: (res: EvalCellResult) => void;
  readonly reject: (err: Error) => void;
  readonly report?: (progress: ToolProgress) => void;
  readonly chunks: string[];
  lastSteps: readonly ToolProgressStep[];
}

export interface EvalCellResult {
  readonly stdout: string;
  readonly stderr: string;
  readonly error?: string;
  readonly steps: readonly ToolProgressStep[];
}

const DEFAULT_EVAL_KERNEL_IDLE_TTL_MS = 10 * 60_000;
const DEFAULT_MAX_EVAL_KERNELS = 4;

class PersistentEvalKernel {
  readonly lang: EvalLang;
  readonly cwd: string;
  private proc: ChildProcessWithoutNullStreams | null = null;
  private readyPromise: Promise<void> | null = null;
  private activeCell: PendingEvalCell | null = null;
  private queue: Promise<void> = Promise.resolve();
  private activeCellCount = 0;
  lastUsedAt = Date.now();

  constructor(lang: EvalLang, cwd: string) {
    this.lang = lang;
    this.cwd = cwd;
  }

  isBusy(): boolean {
    return this.activeCell !== null || this.activeCellCount > 0;
  }

  private async ensureStarted(
    startupTimeoutMs = 15_000,
    signal?: AbortSignal,
  ): Promise<void> {
    if (this.proc && !this.proc.killed && this.proc.exitCode === null) {
      await this.awaitWithTimeoutAndSignal(
        this.readyPromise ?? Promise.resolve(),
        startupTimeoutMs,
        signal,
        `${this.lang} kernel startup timed out`,
      );
      return;
    }

    if (signal?.aborted) {
      throw new Error("Eval aborted");
    }

    // Windows installers provide `python.exe`; `python3` there is usually the Store stub.
    const cmd = this.lang === "bun" ? "bun" : process.platform === "win32" ? "python" : "python3";
    if (!availableInterpreters.get(cmd)) {
      const probe = spawnSync(cmd, ["--version"], {
        timeout: 5000,
        stdio: "ignore",
      });
      if (probe.error) {
        throw wrapSpawnError(probe.error, cmd, this.lang);
      }
      availableInterpreters.set(cmd, true);
    }
    const args =
      this.lang === "python"
        ? ["-u", "-c", PYTHON_KERNEL_SCRIPT]
        : ["-e", BUN_KERNEL_SCRIPT];

    const child = spawn(cmd, args, {
      cwd: this.cwd,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      ...(process.platform === "win32"
        ? { env: { ...process.env, PYTHONUTF8: "1", MIRA_SHELL_SPEC: shellSpecForKernel() } }
        : {}),
    });
    this.proc = child;
    child.stdin.on("error", () => {
      // Ignore EPIPE when process exits mid-write; exit handler rejects activeCell.
    });

    let resolveReady!: () => void;
    let rejectReady!: (err: Error) => void;
    this.readyPromise = new Promise<void>((res, rej) => {
      resolveReady = res;
      rejectReady = rej;
    });
    // Prevent unhandled rejection if child exits when no caller is awaiting readyPromise.
    this.readyPromise.catch(() => {});

    const rl = readline.createInterface({ input: child.stdout });
    rl.on("line", (line) => {
      if (line.startsWith(EVENT_PREFIX)) {
        try {
          const msg = JSON.parse(line.slice(EVENT_PREFIX.length)) as Record<
            string,
            unknown
          >;
          if (msg.type === "ready") {
            availableInterpreters.set(cmd, true);
            resolveReady();
            return;
          }
          if (msg.type === "progress" && this.activeCell) {
            const prog = msg.progress as ToolProgress;
            if (prog.kind === "steps") {
              this.activeCell.lastSteps = prog.steps;
            } else if (prog.kind === "stream") {
              this.activeCell.chunks.push(prog.chunk);
            }
            this.activeCell.report?.(prog);
            return;
          }
          if (msg.type === "done" && this.activeCell && msg.id === this.activeCell.id) {
            const cell = this.activeCell;
            this.activeCell = null;
            const rawStdout = typeof msg.stdout === "string" ? msg.stdout : "";
            const rawStderr = typeof msg.stderr === "string" ? msg.stderr : "";
            const rawError =
              typeof msg.error === "string" && msg.error.length > 0
                ? msg.error
                : undefined;
            const fallbackStdout =
              !rawStdout && !rawStderr && !rawError && cell.chunks.length > 0
                ? cell.chunks.join("")
                : rawStdout;
            cell.resolve({
              stdout: fallbackStdout,
              stderr: rawStderr,
              ...(rawError ? { error: rawError } : {}),
              steps: Array.isArray(msg.steps)
                ? (msg.steps as ToolProgressStep[])
                : cell.lastSteps,
            });
          }
        } catch {
          // Ignore malformed line
        }
      } else if (this.activeCell) {
        const chunk = `${line}\n`;
        this.activeCell.chunks.push(chunk);
        this.activeCell.report?.({
          kind: "stream",
          stream: "stdout",
          chunk,
        });
      }
    });

    child.stderr.on("data", (buf: Buffer) => {
      const chunk = buf.toString("utf8");
      if (this.activeCell) {
        this.activeCell.chunks.push(chunk);
        this.activeCell.report?.({
          kind: "stream",
          stream: "stderr",
          chunk,
        });
      }
    });

    child.on("error", (err) => {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") {
        availableInterpreters.delete(cmd);
      }
      const wrapped = wrapSpawnError(err, cmd, this.lang);
      rejectReady(wrapped);
      if (this.activeCell) {
        const cell = this.activeCell;
        this.activeCell = null;
        cell.reject(wrapped);
      }
    });

    child.on("exit", (code, sig) => {
      if (this.proc === child) {
        this.proc = null;
      }
      const err = new Error(
        `${this.lang} kernel exited unexpectedly (code=${code}, signal=${sig})`,
      );
      rejectReady(err);
      if (this.activeCell) {
        const cell = this.activeCell;
        this.activeCell = null;
        cell.reject(err);
      }
    });

    try {
      await this.awaitWithTimeoutAndSignal(
        this.readyPromise,
        startupTimeoutMs,
        signal,
        `${this.lang} kernel startup timed out`,
      );
    } catch (err) {
      if (this.proc === child) {
        this.dispose();
      }
      throw err;
    }
  }

  private async awaitWithTimeoutAndSignal<T>(
    promise: Promise<T>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    timeoutMessage: string,
  ): Promise<T> {
    if (signal?.aborted) {
      throw new Error("Eval aborted");
    }
    return await new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        signal?.removeEventListener("abort", onAbort);
        reject(new Error(timeoutMessage));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        reject(new Error("Eval aborted"));
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      promise.then(
        (val) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(val);
        },
        (err) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          reject(err);
        },
      );
    });
  }

  async runCell(
    code: string,
    cwd: string,
    timeoutMs: number,
    report?: (progress: ToolProgress) => void,
    signal?: AbortSignal,
  ): Promise<EvalCellResult> {
    if (signal?.aborted) {
      return {
        stdout: "",
        stderr: "",
        error: "Eval aborted",
        steps: [],
      };
    }

    const deadline = Date.now() + timeoutMs;
    this.activeCellCount += 1;
    this.lastUsedAt = Date.now();
    const prev = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((res) => {
      release = res;
    });

    let acquired = false;
    try {
      const waitBudgetMs = Math.max(1, deadline - Date.now());
      await this.awaitWithTimeoutAndSignal(
        prev,
        waitBudgetMs,
        signal,
        `Eval timed out after ${Math.round(timeoutMs / 1000)}s while waiting for previous cell`,
      );
      acquired = true;
    } catch (err) {
      this.activeCellCount = Math.max(0, this.activeCellCount - 1);
      this.lastUsedAt = Date.now();
      // Release our queue slot once `prev` finishes so subsequent cells are never blocked.
      void prev.finally(() => release());
      return {
        stdout: "",
        stderr: "",
        error: err instanceof Error ? err.message : String(err),
        steps: [],
      };
    }

    try {
      const startupBudgetMs = Math.max(
        1,
        Math.min(15_000, deadline - Date.now()),
      );
      await this.ensureStarted(startupBudgetMs, signal);
      const proc = this.proc;
      if (!proc) {
        throw new Error(`Failed to start ${this.lang} kernel`);
      }

      const remainingMs = Math.max(1, deadline - Date.now());
      const id = crypto.randomUUID();
      return await new Promise<EvalCellResult>((resolve, reject) => {
        const cell: PendingEvalCell = {
          id,
          resolve,
          reject,
          report,
          chunks: [],
          lastSteps: [],
        };
        this.activeCell = cell;

        const finishWithAbort = (reason: string) => {
          if (this.activeCell?.id !== id) return;
          this.activeCell = null;
          // Mark any running step as error and report final state
          const failedSteps = cell.lastSteps.map((s) =>
            s.status === "running" ? { ...s, status: "error" as const } : s,
          );
          if (failedSteps.length > 0) {
            report?.({ kind: "steps", steps: failedSteps });
          }
          this.dispose();
          resolve({
            stdout: cell.chunks.join(""),
            stderr: "",
            error: reason,
            steps: failedSteps,
          });
        };

        const timer = setTimeout(() => {
          finishWithAbort(`Eval timed out after ${Math.round(timeoutMs / 1000)}s`);
        }, remainingMs);

        const onAbort = () => {
          clearTimeout(timer);
          finishWithAbort("Eval aborted");
        };
        signal?.addEventListener("abort", onAbort, { once: true });

        const origResolve = cell.resolve;
        const origReject = cell.reject;
        (cell as { resolve: (r: EvalCellResult) => void }).resolve = (r) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          origResolve(r);
        };
        (cell as { reject: (e: Error) => void }).reject = (e) => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          origReject(e);
        };

        try {
          proc.stdin.write(`${JSON.stringify({ id, code, cwd })}\n`);
        } catch (err) {
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          if (this.activeCell?.id === id) {
            this.activeCell = null;
          }
          this.dispose();
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    } finally {
      this.activeCellCount = Math.max(0, this.activeCellCount - 1);
      this.lastUsedAt = Date.now();
      if (acquired) {
        release();
      }
    }
  }

  dispose(): void {
    const proc = this.proc;
    this.proc = null;
    this.readyPromise = null;
    if (proc && !proc.killed) {
      if (typeof proc.pid === "number") {
        try {
          killProcessGroup(proc.pid, "SIGKILL");
          return;
        } catch {
          // Fall through to direct child kill
        }
      }
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }
  }
}

export interface EvalKernelManagerOptions {
  readonly idleTimeoutMs?: number;
  readonly maxKernels?: number;
}

export class EvalKernelManager {
  private readonly kernels = new Map<string, PersistentEvalKernel>();
  private readonly idleTimeoutMs: number;
  private readonly maxKernels: number;
  private idleSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: EvalKernelManagerOptions) {
    this.idleTimeoutMs =
      options?.idleTimeoutMs ?? DEFAULT_EVAL_KERNEL_IDLE_TTL_MS;
    this.maxKernels = Math.max(
      1,
      options?.maxKernels ?? DEFAULT_MAX_EVAL_KERNELS,
    );
  }

  private getKey(lang: EvalLang, cwd: string): string {
    return `${lang}:${cwd}`;
  }

  private ensureIdleSweeper(): void {
    if (this.idleSweepTimer || this.idleTimeoutMs <= 0) return;
    const intervalMs = Math.max(
      1_000,
      Math.min(60_000, Math.floor(this.idleTimeoutMs / 2)),
    );
    this.idleSweepTimer = setInterval(() => {
      this.sweepIdleKernels();
    }, intervalMs);
    this.idleSweepTimer.unref?.();
  }

  private stopIdleSweeperIfEmpty(): void {
    if (this.kernels.size === 0 && this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
  }

  sweepIdleKernels(now = Date.now()): number {
    let disposed = 0;
    for (const [key, kernel] of [...this.kernels.entries()]) {
      if (kernel.isBusy()) continue;
      if (now - kernel.lastUsedAt >= this.idleTimeoutMs) {
        kernel.dispose();
        this.kernels.delete(key);
        disposed += 1;
      }
    }
    this.stopIdleSweeperIfEmpty();
    return disposed;
  }

  private evictExcessIdleKernels(preserveKey: string): void {
    if (this.kernels.size < this.maxKernels) return;
    const candidates = [...this.kernels.entries()]
      .filter(([key, kernel]) => key !== preserveKey && !kernel.isBusy())
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    while (this.kernels.size >= this.maxKernels && candidates.length > 0) {
      const oldest = candidates.shift();
      if (!oldest) break;
      oldest[1].dispose();
      this.kernels.delete(oldest[0]);
    }
  }

  kernelCount(): number {
    return this.kernels.size;
  }

  async execute(
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> {
    const code = typeof args.code === "string" ? args.code : "";
    if (!code.trim()) {
      return {
        content: [{ type: "text", text: 'Missing required parameter "code".' }],
        isError: true,
      };
    }

    const rawLang = typeof args.lang === "string" ? args.lang.toLowerCase() : "bun";
    const lang: EvalLang =
      rawLang === "python" || rawLang === "py" ? "python" : "bun";
    const cwd = ctx?.cwd || process.cwd();
    const rawTimeout =
      typeof args.timeout === "number" && Number.isFinite(args.timeout) && args.timeout > 0
        ? Math.min(MAX_EVAL_TIMEOUT_SEC, args.timeout)
        : DEFAULT_EVAL_TIMEOUT_SEC;
    const timeoutMs = Math.round(rawTimeout * 1000);
    const key = this.getKey(lang, cwd);

    if (args.reset === true) {
      this.kernels.get(key)?.dispose();
      this.kernels.delete(key);
    }

    let kernel = this.kernels.get(key);
    if (!kernel) {
      this.evictExcessIdleKernels(key);
      kernel = new PersistentEvalKernel(lang, cwd);
      this.kernels.set(key, kernel);
      this.ensureIdleSweeper();
    } else {
      // Refresh LRU insertion order
      this.kernels.delete(key);
      this.kernels.set(key, kernel);
    }

    const res = await kernel.runCell(
      code,
      cwd,
      timeoutMs,
      ctx?.report,
      ctx?.signal,
    );

    const parts: string[] = [];
    if (res.stdout) parts.push(res.stdout.trimEnd());
    if (res.stderr) parts.push(res.stderr.trimEnd());
    if (res.error) parts.push(res.error.trimEnd());

    const joined = parts.join("\n");
    if (joined.length > 24_000) {
      const evalSessionId =
        typeof ctx?.metadata?.sessionId === "string"
          ? ctx.metadata.sessionId
          : undefined;
      const spill = defaultOutputSpillStore.registerSpill({
        label: `eval (${lang})`,
        text: joined,
        ...(evalSessionId ? { sessionId: evalSessionId } : {}),
      });
      const head = joined.slice(0, 6_000).trimEnd();
      const tail = joined.slice(-12_000).trimStart();
      return {
        content: [
          {
            type: "text",
            text: `${head}\n\n... [eval output truncated (${joined.length} chars) — read "proc://spill/${spill.id}:1-200" or grep "proc://spill/${spill.id}"] ...\n\n${tail}`,
          },
        ],
        ...(res.error ? { isError: true } : {}),
      };
    }

    return {
      content: [{ type: "text", text: joined || "(no output)" }],
      ...(res.error ? { isError: true } : {}),
    };
  }

  disposeAll(): void {
    if (this.idleSweepTimer) {
      clearInterval(this.idleSweepTimer);
      this.idleSweepTimer = null;
    }
    for (const k of this.kernels.values()) {
      k.dispose();
    }
    this.kernels.clear();
  }
}

export function createCoreEvalToolProvider(
  manager = new EvalKernelManager(),
  kernel?: Kernel,
): { provider: ToolProvider; manager: EvalKernelManager } {
  const provider: ToolProvider = {
    id: CORE_EVAL_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [EVAL_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== "eval") {
        const isEn = isEnglishUiLanguage(
          kernel?.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
        );
        return {
          content: [
            {
              type: "text",
              text: isEn ? `Unknown eval tool: "${call.name}"` : `未知的 eval 工具："${call.name}"`,
            },
          ],
          isError: true,
        };
      }
      return manager.execute(call.arguments, ctx);
    },
  };
  return { provider, manager };
}

export function registerCoreEvalTool(kernel: Kernel): EvalKernelManager {
  const existing = kernel.contributions.getAll<ToolProvider>(TOOL_EXTENSION_POINT);
  const found = existing.find((p) => p.id === CORE_EVAL_TOOL_PROVIDER_ID);
  if (found) {
    return new EvalKernelManager();
  }
  const { provider, manager } = createCoreEvalToolProvider(undefined, kernel);
  kernel.contributions.add(TOOL_EXTENSION_POINT, provider, "core");
  return manager;
}
