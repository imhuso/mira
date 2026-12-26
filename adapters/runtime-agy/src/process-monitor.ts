import { execFile } from "node:child_process";
import type { ExecSlotLease } from "@mira/runtime-api";

export interface ProcessEntry {
  readonly pid: number;
  readonly ppid: number;
  /** Process start time in epoch ms (1-second resolution from `ps lstart`). */
  readonly startTimeMs: number;
  /** Canonical start-time token used to guard against PID reuse. */
  readonly startToken: string;
  readonly args: string;
}

/** Returns live OS processes, or `undefined` when process listing failed / timed out / is unavailable. */
export type ProcessListProvider = () => Promise<readonly ProcessEntry[] | undefined>;

const PS_LINE_RE =
  /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d+\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(.*)$/;

/**
 * Parses `ps -axo pid=,ppid=,lstart=,args=` output on macOS / Linux.
 */
export function parsePsOutput(stdout: string): ProcessEntry[] {
  const entries: ProcessEntry[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = PS_LINE_RE.exec(line);
    if (!match?.[1] || !match[2] || !match[3] || match[4] === undefined) {
      continue;
    }
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isFinite(pid) || pid <= 0 || !Number.isFinite(ppid) || ppid < 0) {
      continue;
    }
    const startToken = match[3].replace(/\s+/g, " ").trim();
    const startTimeMs = Date.parse(startToken);
    if (!Number.isFinite(startTimeMs)) continue;
    entries.push({
      pid,
      ppid,
      startTimeMs,
      startToken,
      args: match[4],
    });
  }
  return entries;
}

/**
 * Lists live OS processes asynchronously via `ps` (POSIX only).
 * Returns `undefined` on Windows, on `ps` error/timeout, or on unparseable empty output
 * so callers can distinguish listing failures from a confirmed process exit.
 */
export function listSystemProcesses(): Promise<readonly ProcessEntry[] | undefined> {
  if (process.platform === "win32") {
    return Promise.resolve(undefined);
  }
  return new Promise((resolve) => {
    execFile(
      "ps",
      ["-axo", "pid=,ppid=,lstart=,args="],
      {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
        env: { ...process.env, LC_ALL: "C" },
      },
      (err, stdout) => {
        if (err || !stdout) {
          resolve(undefined);
          return;
        }
        const entries = parsePsOutput(stdout);
        resolve(entries.length > 0 ? entries : undefined);
      },
    );
  });
}

function normalizeCommandText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

/**
 * Unquotes shell tokens (handling single quotes, double quotes, and backslash
 * escapes) so a shell `CommandLine` matches `ps args` even when `zsh -c`
 * performs an implicit `exec` and drops outer shell quotes from argv.
 */
function shellUnquoteCommand(raw: string): string {
  const tokens: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let hasToken = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (inDouble) {
      if (ch === '"') {
        inDouble = false;
      } else if (ch === "\\" && i + 1 < raw.length) {
        const next = raw[i + 1]!;
        if (next === '"' || next === "\\" || next === "$" || next === "`") {
          current += next;
          i += 1;
        } else {
          current += ch;
        }
      } else {
        current += ch;
      }
      hasToken = true;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      hasToken = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      hasToken = true;
      continue;
    }
    if (ch === "\\" && i + 1 < raw.length) {
      current += raw[i + 1]!;
      i += 1;
      hasToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (hasToken) {
        tokens.push(current);
        current = "";
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (hasToken) {
    tokens.push(current);
  }
  return tokens.join(" ");
}

function stripArgv0Dir(command: string): string {
  const spaceIdx = command.indexOf(" ");
  const first = spaceIdx === -1 ? command : command.slice(0, spaceIdx);
  const slashIdx = first.lastIndexOf("/");
  if (slashIdx === -1) return command;
  const base = first.slice(slashIdx + 1);
  if (!base) return command;
  return spaceIdx === -1 ? base : `${base}${command.slice(spaceIdx)}`;
}

function commandMatchesProcessArgs(commandLine: string, procArgs: string): boolean {
  const needle = normalizeCommandText(commandLine);
  const args = normalizeCommandText(procArgs);
  if (!needle || !args) return false;
  if (args === needle || args.includes(needle)) return true;

  const unquotedNeedle = normalizeCommandText(shellUnquoteCommand(commandLine));
  if (!unquotedNeedle) return false;
  if (args === unquotedNeedle || args.includes(unquotedNeedle)) return true;

  const argsWithBase0 = stripArgv0Dir(args);
  if (argsWithBase0 === unquotedNeedle || argsWithBase0.includes(unquotedNeedle)) {
    return true;
  }
  const needleWithBase0 = stripArgv0Dir(unquotedNeedle);
  if (argsWithBase0 === needleWithBase0 || argsWithBase0.includes(needleWithBase0)) {
    return true;
  }
  return false;
}

export interface FindMatchingDescendantInput {
  readonly rootPid: number;
  readonly commandLine: string;
  readonly allowedAtMs: number;
  readonly excludePids?: ReadonlySet<number>;
  readonly processes: readonly ProcessEntry[];
}

/**
 * Finds a live descendant process of `rootPid` started at or after `allowedAtMs`
 * whose command line matches `commandLine`.
 *
 * Prefers the shallowest descendant (e.g. `zsh -c <CommandLine>` over an inner
 * child process) so compound commands stay tracked until the entire shell exits.
 */
export function findMatchingDescendant(
  input: FindMatchingDescendantInput,
): ProcessEntry | undefined {
  const needle = normalizeCommandText(input.commandLine);
  if (!needle || !Number.isFinite(input.rootPid) || input.rootPid <= 0) {
    return undefined;
  }

  // Build parent -> children map and BFS from rootPid to obtain descendant depths.
  const childrenByPpid = new Map<number, ProcessEntry[]>();
  for (const proc of input.processes) {
    let list = childrenByPpid.get(proc.ppid);
    if (!list) {
      list = [];
      childrenByPpid.set(proc.ppid, list);
    }
    list.push(proc);
  }

  const depthByPid = new Map<number, number>();
  const queue: Array<{ readonly pid: number; readonly depth: number }> = [
    { pid: input.rootPid, depth: 0 },
  ];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    const children = childrenByPpid.get(cur.pid);
    if (!children) continue;
    for (const child of children) {
      if (child.pid === input.rootPid || depthByPid.has(child.pid)) continue;
      const nextDepth = cur.depth + 1;
      depthByPid.set(child.pid, nextDepth);
      queue.push({ pid: child.pid, depth: nextDepth });
    }
  }

  if (depthByPid.size === 0) {
    return undefined;
  }

  // `ps lstart` has 1-second resolution (truncated down to whole seconds), so allow
  // up to 1 second of floor slack below `allowedAtMs`.
  const minStartTimeMs = Math.floor(input.allowedAtMs / 1000) * 1000 - 1_000;

  let best: { readonly proc: ProcessEntry; readonly depth: number } | undefined;
  for (const proc of input.processes) {
    const depth = depthByPid.get(proc.pid);
    if (depth === undefined) continue;
    if (input.excludePids?.has(proc.pid)) continue;
    if (proc.startTimeMs < minStartTimeMs) continue;

    if (!commandMatchesProcessArgs(input.commandLine, proc.args)) {
      continue;
    }

    if (
      !best ||
      depth < best.depth ||
      (depth === best.depth && proc.startTimeMs > best.proc.startTimeMs) ||
      (depth === best.depth &&
        proc.startTimeMs === best.proc.startTimeMs &&
        proc.pid < best.proc.pid)
    ) {
      best = { proc, depth };
    }
  }

  return best?.proc;
}

interface TrackedBackgroundLease {
  readonly id: number;
  readonly pid: number;
  readonly startToken: string;
  readonly lease: ExecSlotLease;
}

const DEFAULT_BACKGROUND_POLL_INTERVAL_MS = 2_500;

/**
 * One low-frequency shared process watcher across all backgrounded `agy` commands.
 * Guards against PID reuse by matching both `pid` and `startToken` (`lstart`).
 */
export class BackgroundExecLeaseWatcher {
  private readonly listProcesses: ProcessListProvider;
  private readonly pollIntervalMs: number;
  private readonly tracked = new Map<number, TrackedBackgroundLease>();
  private nextId = 1;
  private generation = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private polling = false;

  constructor(options?: {
    readonly listProcesses?: ProcessListProvider;
    readonly pollIntervalMs?: number;
  }) {
    this.listProcesses = options?.listProcesses ?? listSystemProcesses;
    this.pollIntervalMs =
      options?.pollIntervalMs ?? DEFAULT_BACKGROUND_POLL_INTERVAL_MS;
  }

  get activeCount(): number {
    return this.tracked.size;
  }

  getTrackedPids(): Set<number> {
    const out = new Set<number>();
    for (const item of this.tracked.values()) {
      out.add(item.pid);
    }
    return out;
  }

  track(input: {
    readonly pid: number;
    readonly startToken: string;
    readonly lease: ExecSlotLease;
  }): void {
    const id = this.nextId++;
    this.tracked.set(id, {
      id,
      pid: input.pid,
      startToken: input.startToken,
      lease: input.lease,
    });
    this.ensureTimer();
  }

  private ensureTimer(): void {
    if (this.timer !== null || this.tracked.size === 0) {
      return;
    }
    this.timer = setInterval(() => {
      void this.checkNow();
    }, this.pollIntervalMs);
    this.timer.unref?.();
  }

  private stopTimerIfEmpty(): void {
    if (this.tracked.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async checkNow(): Promise<void> {
    if (this.polling || this.tracked.size === 0) {
      return;
    }
    this.polling = true;
    const gen = this.generation;
    try {
      let processes: readonly ProcessEntry[] | undefined;
      try {
        processes = await this.listProcesses();
      } catch {
        // Process listing failed / timed out: keep all leases and retry on next tick.
        return;
      }
      if (gen !== this.generation || !processes) {
        return;
      }
      const byPid = new Map<number, ProcessEntry>();
      for (const proc of processes) {
        byPid.set(proc.pid, proc);
      }

      for (const [id, entry] of [...this.tracked.entries()]) {
        const live = byPid.get(entry.pid);
        // Release when the PID is gone OR reused by a process with a different start time.
        if (!live || live.startToken !== entry.startToken) {
          this.tracked.delete(id);
          try {
            entry.lease.release();
          } catch {
            // Idempotent best-effort release.
          }
        }
      }
      this.stopTimerIfEmpty();
    } finally {
      this.polling = false;
    }
  }

  /**
   * Stops the poll timer and releases all currently tracked leases.
   * Leaves the watcher reusable if the owning `AgyRuntime` reconnects later.
   */
  dispose(): void {
    this.generation += 1;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const [id, entry] of [...this.tracked.entries()]) {
      this.tracked.delete(id);
      try {
        entry.lease.release();
      } catch {
        // Best-effort release.
      }
    }
  }
}
