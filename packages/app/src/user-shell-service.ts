import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import type { Kernel } from "@mira/kernel";
import type { Store } from "@mira/store-api";
import type { HookInvocation, HookVerdict } from "@mira/tool-api";
import type {
  SessionShellFinishedPayload,
  SessionShellOutputPayload,
  SessionShellStartedPayload,
  SessionShellUpdatedPayload,
  UserShellRunSource,
  UserShellRunStatus,
} from "@mira/ui-api";
import { AppError } from "./errors.ts";
import { GITHUB_APP_SERVICE_NAME, type GithubAppService } from "./github-app-service.ts";
import { PROCESS_GUARD_CORE_PID_ENV } from "./process-guard.ts";
import { shellInvocation } from "./shell.ts";
import {
  SESSION_SHELL_FINISHED_TOPIC,
  SESSION_SHELL_OUTPUT_TOPIC,
  SESSION_SHELL_STARTED_TOPIC,
  SESSION_SHELL_UPDATED_TOPIC,
} from "./session/session-helpers.ts";

export interface UserShellSessionHost {
  getSession(
    sessionId: string,
  ): { readonly id: string; readonly cwd: string; readonly status: string } | undefined;
  recordUserShellActivity(sessionId: string, command: string): void;
  continueSession(
    sessionId: string,
    options?: { readonly force?: boolean },
  ): Promise<unknown>;
}

export interface UserShellHookEvaluator {
  evaluate(inv: HookInvocation): Promise<HookVerdict>;
}

export const USER_SHELL_SERVICE_NAME = "userShell";

const DEFAULT_USER_SHELL_TIMEOUT_MS = 300_000;
const MAX_CAPTURED_SHELL_CHARS = 65_536;
const MAX_MODEL_SHELL_CHARS = 12_000;
const OUTPUT_EMIT_THROTTLE_MS = 48;
const KILL_GRACE_MS = 1_200;

// Matches standard CSI/OSC ANSI escape sequences so LLM context receives clean plain text.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI CSI/OSC stripping
const ANSI_ESCAPE_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;

export function stripAnsiForContext(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "").replace(/\r\n/g, "\n");
}

export interface StoredUserShellRun {
  readonly runId: string;
  readonly sessionId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: Exclude<UserShellRunStatus, "running">;
  readonly output: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  includeInContext: boolean;
  sentToModel: boolean;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
  readonly blocked?: boolean;
  readonly ruleId?: string;
  readonly reason?: string;
  readonly source?: UserShellRunSource;
  readonly startedAt: number;
  readonly finishedAt: number;
}

export interface RunUserShellInput {
  readonly sessionId: string;
  readonly command: string;
  readonly includeInContext?: boolean;
  readonly source?: UserShellRunSource;
  readonly wait?: boolean;
  readonly autoContinue?: boolean;
  readonly timeoutMs?: number;
  readonly callerKind?: string;
}

export interface RunUserShellResult {
  readonly ok: boolean;
  readonly started?: boolean;
  readonly runId: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: UserShellRunStatus;
  readonly stdout: string;
  readonly stderr: string;
  readonly output: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly includeInContext: boolean;
  readonly sentToModel: boolean;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
  readonly blocked?: boolean;
  readonly ruleId?: string;
  readonly reason?: string;
}

interface ActiveShellExecution {
  readonly runId: string;
  readonly sessionId: string;
  readonly command: string;
  readonly cwd: string;
  readonly startedAt: number;
  includeInContext: boolean;
  cancelled: boolean;
  timedOut: boolean;
  readonly child: ChildProcess;
  killTimer?: ReturnType<typeof setTimeout>;
  readonly done: Promise<RunUserShellResult>;
}

function resolvePosixShell(): string {
  const envShell = process.env.SHELL?.trim();
  if (envShell && fs.existsSync(envShell)) {
    return envShell;
  }
  for (const candidate of ["/bin/zsh", "/bin/bash", "/bin/sh"]) {
    if (fs.existsSync(candidate)) {
      return candidate;
    }
  }
  return "/bin/sh";
}

function truncateTail(
  text: string,
  maxChars: number,
): { readonly text: string; readonly truncated: boolean } {
  if (text.length <= maxChars) {
    return { text, truncated: false };
  }
  return {
    text: text.slice(text.length - maxChars),
    truncated: true,
  };
}

export function formatUserShellRunForModel(run: {
  readonly command: string;
  readonly output: string;
  readonly exitCode: number | null;
  readonly cancelled?: boolean;
  readonly truncated?: boolean;
}): {
  readonly cleanOutput: string;
  readonly truncated: boolean;
  readonly markdown: string;
} {
  const plain = stripAnsiForContext(run.output).trimEnd();
  const clipped = truncateTail(plain, MAX_MODEL_SHELL_CHARS);
  const isTruncated = Boolean(run.truncated || clipped.truncated);
  const lines: string[] = [`Ran \`${run.command}\``];
  if (clipped.text.length > 0) {
    lines.push(`\`\`\`\n${clipped.text}\n\`\`\``);
  } else {
    lines.push("(no output)");
  }
  if (run.cancelled) {
    lines.push("\n(command cancelled)");
  } else if (run.exitCode !== null && run.exitCode !== 0) {
    lines.push(`\nCommand exited with code ${run.exitCode}`);
  }
  if (isTruncated) {
    lines.push("\n(output truncated to most recent lines)");
  }
  return {
    cleanOutput: clipped.text,
    truncated: isTruncated,
    markdown: lines.join("\n"),
  };
}

export function formatUserShellRunsForContext(
  runs: readonly {
    readonly command: string;
    readonly output: string;
    readonly exitCode: number | null;
    readonly cancelled?: boolean;
    readonly truncated?: boolean;
  }[],
): string {
  if (runs.length === 0) return "";
  return runs.map((r) => formatUserShellRunForModel(r).markdown).join("\n\n");
}

let shellRunCounter = 0;

function nextShellRunId(): string {
  return `ush_${Date.now().toString(36)}_${(++shellRunCounter).toString(36)}`;
}

export class UserShellService {
  private readonly kernel: Kernel;
  private readonly getSessions: () => UserShellSessionHost;
  private readonly getHooks: () => UserShellHookEvaluator | undefined;
  private readonly runsBySession = new Map<
    string,
    Map<string, StoredUserShellRun>
  >();
  private readonly hydratedSessions = new Set<string>();
  private readonly activeByRunId = new Map<string, ActiveShellExecution>();
  private readonly activeLocalRunTokens = new Set<string>();

  constructor(
    kernel: Kernel,
    deps: {
      readonly sessions: () => UserShellSessionHost;
      readonly hooks?: () => UserShellHookEvaluator | undefined;
    },
  ) {
    this.kernel = kernel;
    this.getSessions = deps.sessions;
    this.getHooks =
      deps.hooks ??
      (() => kernel.services.tryGet<UserShellHookEvaluator>("hooks"));
  }

  hasActiveLocalRunToken(token: string): boolean {
    return Boolean(token) && this.activeLocalRunTokens.has(token);
  }

  private getStore(): Store | undefined {
    return this.kernel.services.tryGet<Store>("store");
  }

  private async appendAndEmit<TPayload>(
    topic: string,
    sessionId: string,
    payload: TPayload,
  ): Promise<void> {
    const store = this.getStore();
    if (store) {
      await store.events
        .append({
          type: topic,
          streamId: sessionId,
          payload,
        })
        .catch((err: unknown) => {
          console.error(`[user-shell] Failed to persist ${topic}:`, err);
        });
    }
    this.kernel.events.emit(topic, payload);
  }

  private async ensureHydrated(
    sessionId: string,
  ): Promise<Map<string, StoredUserShellRun>> {
    let map = this.runsBySession.get(sessionId);
    if (this.hydratedSessions.has(sessionId) && map) {
      return map;
    }
    if (!map) {
      map = new Map();
      this.runsBySession.set(sessionId, map);
    }
    this.hydratedSessions.add(sessionId);

    const store = this.getStore();
    if (!store) {
      return map;
    }
    try {
      const events = await store.events.read({
        streamId: sessionId,
        type: SESSION_SHELL_FINISHED_TOPIC,
      });
      for (const ev of events) {
        if (ev.type === SESSION_SHELL_FINISHED_TOPIC) {
          const p = ev.payload as Partial<SessionShellFinishedPayload> | undefined;
          if (!p || typeof p.runId !== "string" || typeof p.command !== "string") {
            continue;
          }
          if (map.has(p.runId)) {
            continue;
          }
          map.set(p.runId, {
            runId: p.runId,
            sessionId,
            command: p.command,
            cwd: typeof p.cwd === "string" ? p.cwd : process.cwd(),
            status:
              p.status === "error" ||
              p.status === "cancelled" ||
              p.status === "blocked"
                ? p.status
                : "done",
            output: typeof p.output === "string" ? p.output : "",
            stdout: typeof p.stdout === "string" ? p.stdout : "",
            stderr: typeof p.stderr === "string" ? p.stderr : "",
            exitCode: typeof p.exitCode === "number" ? p.exitCode : null,
            durationMs: typeof p.durationMs === "number" ? p.durationMs : 0,
            includeInContext: p.includeInContext === true,
            sentToModel: p.sentToModel === true,
            ...(p.cancelled ? { cancelled: true } : {}),
            ...(p.truncated ? { truncated: true } : {}),
            ...(p.blocked ? { blocked: true } : {}),
            ...(typeof p.ruleId === "string" ? { ruleId: p.ruleId } : {}),
            ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
            ...(p.source ? { source: p.source } : {}),
            startedAt:
              typeof p.startedAt === "number" ? p.startedAt : ev.timestamp,
            finishedAt:
              typeof p.finishedAt === "number" ? p.finishedAt : ev.timestamp,
          });
        } else if (ev.type === SESSION_SHELL_UPDATED_TOPIC) {
          const p = ev.payload as Partial<SessionShellUpdatedPayload> | undefined;
          if (!p || typeof p.runId !== "string") continue;
          const existing = map.get(p.runId);
          if (!existing) continue;
          if (typeof p.includeInContext === "boolean") {
            existing.includeInContext = p.includeInContext;
          }
          if (typeof p.sentToModel === "boolean") {
            existing.sentToModel = p.sentToModel;
          }
        }
      }
    } catch (err) {
      console.error("[user-shell] Failed to hydrate shell history:", err);
    }
    return map;
  }

  async runShell(input: RunUserShellInput): Promise<RunUserShellResult> {
    const command = input.command.trim();
    if (!command) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        "Shell command cannot be empty",
      );
    }
    const sessions = this.getSessions();
    const session = sessions.getSession(input.sessionId);
    const cwd =
      session?.cwd && fs.existsSync(session.cwd) ? session.cwd : process.cwd();
    const includeInContext = input.includeInContext !== false;
    const wait = input.wait !== false;
    const autoContinue = input.autoContinue === true;
    const timeoutMs =
      typeof input.timeoutMs === "number" && input.timeoutMs > 0
        ? input.timeoutMs
        : DEFAULT_USER_SHELL_TIMEOUT_MS;
    const runId = nextShellRunId();
    const startedAt = Date.now();

    const hooks = this.getHooks();
    if (hooks) {
      const verdict = await hooks.evaluate({
        phase: "tool.before",
        sessionId: input.sessionId,
        cwd,
        toolName: "bash",
        command,
        args: { command },
        actor: "user",
      });
      if (!verdict.allow) {
        const reason = verdict.reason ?? "Blocked by safety rule";
        const finishedAt = Date.now();
        const blockedPayload: SessionShellFinishedPayload = {
          sessionId: input.sessionId,
          runId,
          command,
          cwd,
          status: "blocked",
          output: reason,
          stdout: "",
          stderr: reason,
          exitCode: 126,
          durationMs: 0,
          includeInContext: false,
          sentToModel: false,
          blocked: true,
          ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
          reason,
          ...(input.source ? { source: input.source } : {}),
          startedAt,
          finishedAt,
        };
        const map = await this.ensureHydrated(input.sessionId);
        map.set(runId, { ...blockedPayload });
        await this.appendAndEmit(
          SESSION_SHELL_FINISHED_TOPIC,
          input.sessionId,
          blockedPayload,
        );
        return {
          ok: false,
          runId,
          command,
          cwd,
          status: "blocked",
          stdout: "",
          stderr: reason,
          output: reason,
          exitCode: 126,
          durationMs: 0,
          includeInContext: false,
          sentToModel: false,
          blocked: true,
          ...(verdict.ruleId ? { ruleId: verdict.ruleId } : {}),
          reason,
        };
      }
    }

    const startedPayload: SessionShellStartedPayload = {
      sessionId: input.sessionId,
      runId,
      command,
      cwd,
      includeInContext,
      ...(input.source ? { source: input.source } : {}),
      startedAt,
    };
    sessions.recordUserShellActivity(input.sessionId, command);
    await this.appendAndEmit(
      SESSION_SHELL_STARTED_TOPIC,
      input.sessionId,
      startedPayload,
    );

    // Windows uses the same PowerShell entry the permission hooks analyzed.
    const isWin = process.platform === "win32";
    const powershell = isWin ? shellInvocation(command) : null;
    const shellBin = powershell?.file ?? resolvePosixShell();
    const shellArgs = powershell ? [...powershell.args] : ["-lc", command];

    const githubAppEnv =
      (await this.kernel.services
        .tryGet<GithubAppService>(GITHUB_APP_SERVICE_NAME)
        ?.sessionEnv(cwd)) ?? {};
    const inheritedEnv: NodeJS.ProcessEnv = { ...process.env };
    delete inheritedEnv.MIRA_SESSION_ID;
    delete inheritedEnv.MIRA_AGENT_SESSION_ID;
    delete inheritedEnv.MIRA_USER_SHELL_TOKEN;
    delete inheritedEnv[PROCESS_GUARD_CORE_PID_ENV];
    const localRunToken =
      input.callerKind === "local" ? randomBytes(24).toString("hex") : undefined;
    if (localRunToken) {
      this.activeLocalRunTokens.add(localRunToken);
    }
    const child = spawn(shellBin, shellArgs, {
      cwd,
      detached: !isWin,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        ...inheritedEnv,
        TERM: process.env.TERM || "xterm-256color",
        ...githubAppEnv,
        ...(localRunToken ? { MIRA_USER_SHELL_TOKEN: localRunToken } : {}),
        ...powershell?.env,
      },
    });

    let stdoutBuf = "";
    let stderrBuf = "";
    let combinedBuf = "";
    let truncated = false;
    let pendingChunk = "";
    let flushTimer: ReturnType<typeof setTimeout> | undefined;

    const flushOutputEvent = () => {
      if (flushTimer !== undefined) {
        clearTimeout(flushTimer);
        flushTimer = undefined;
      }
      if (!pendingChunk) return;
      const chunk = pendingChunk;
      pendingChunk = "";
      const payload: SessionShellOutputPayload = {
        sessionId: input.sessionId,
        runId,
        chunk,
        output: combinedBuf,
        ...(truncated ? { truncated: true } : {}),
      };
      this.kernel.events.emit(SESSION_SHELL_OUTPUT_TOPIC, payload);
    };

    const scheduleOutputFlush = () => {
      if (flushTimer !== undefined) return;
      flushTimer = setTimeout(flushOutputEvent, OUTPUT_EMIT_THROTTLE_MS);
    };

    const appendStream = (kind: "stdout" | "stderr", chunkStr: string) => {
      if (!chunkStr) return;
      if (kind === "stdout") {
        const next = truncateTail(stdoutBuf + chunkStr, MAX_CAPTURED_SHELL_CHARS);
        stdoutBuf = next.text;
        if (next.truncated) truncated = true;
      } else {
        const next = truncateTail(stderrBuf + chunkStr, MAX_CAPTURED_SHELL_CHARS);
        stderrBuf = next.text;
        if (next.truncated) truncated = true;
      }
      const nextCombined = truncateTail(
        combinedBuf + chunkStr,
        MAX_CAPTURED_SHELL_CHARS,
      );
      combinedBuf = nextCombined.text;
      if (nextCombined.truncated) truncated = true;
      pendingChunk += chunkStr;
      scheduleOutputFlush();
    };

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (d: string) => appendStream("stdout", d));
    child.stderr?.on("data", (d: string) => appendStream("stderr", d));

    let activeEntry!: ActiveShellExecution;

    const done = new Promise<RunUserShellResult>((resolve) => {
      const timeoutHandle = setTimeout(() => {
        activeEntry.timedOut = true;
        this.terminateChild(activeEntry);
      }, timeoutMs);

      let settled = false;
      const finalize = async (
        exitCode: number | null,
        spawnError?: Error,
      ): Promise<void> => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutHandle);
        if (activeEntry.killTimer !== undefined) {
          clearTimeout(activeEntry.killTimer);
          activeEntry.killTimer = undefined;
        }
        this.activeByRunId.delete(runId);
        if (localRunToken) {
          this.activeLocalRunTokens.delete(localRunToken);
        }

        if (spawnError) {
          appendStream("stderr", `${spawnError.message}\n`);
        }
        if (activeEntry.timedOut) {
          appendStream(
            "stderr",
            `\n[Command timed out after ${Math.round(timeoutMs / 1000)}s]\n`,
          );
        }
        flushOutputEvent();

        const finishedAt = Date.now();
        const durationMs = Math.max(0, finishedAt - startedAt);
        const cancelled = activeEntry.cancelled;
        const effectiveExitCode =
          cancelled || activeEntry.timedOut
            ? exitCode ?? 130
            : spawnError
              ? 1
              : exitCode ?? 0;
        const status: Exclude<UserShellRunStatus, "running"> = cancelled
          ? "cancelled"
          : effectiveExitCode === 0 && !activeEntry.timedOut && !spawnError
            ? "done"
            : "error";
        const effectiveInclude = activeEntry.includeInContext;

        const stored: StoredUserShellRun = {
          runId,
          sessionId: input.sessionId,
          command,
          cwd,
          status,
          output: combinedBuf,
          stdout: stdoutBuf,
          stderr: stderrBuf,
          exitCode: effectiveExitCode,
          durationMs,
          includeInContext: effectiveInclude,
          sentToModel: false,
          ...(cancelled ? { cancelled: true } : {}),
          ...(truncated ? { truncated: true } : {}),
          ...(input.source ? { source: input.source } : {}),
          startedAt,
          finishedAt,
        };

        const map = await this.ensureHydrated(input.sessionId);
        map.set(runId, stored);

        const finishedPayload: SessionShellFinishedPayload = {
          sessionId: input.sessionId,
          runId,
          command,
          cwd,
          status,
          output: combinedBuf,
          stdout: stdoutBuf,
          stderr: stderrBuf,
          exitCode: effectiveExitCode,
          durationMs,
          includeInContext: effectiveInclude,
          sentToModel: false,
          ...(cancelled ? { cancelled: true } : {}),
          ...(truncated ? { truncated: true } : {}),
          ...(input.source ? { source: input.source } : {}),
          startedAt,
          finishedAt,
        };
        await this.appendAndEmit(
          SESSION_SHELL_FINISHED_TOPIC,
          input.sessionId,
          finishedPayload,
        );

        if (autoContinue && effectiveInclude && !cancelled) {
          const curSession = sessions.getSession(input.sessionId);
          if (curSession && curSession.status !== "disposed") {
            void sessions
              .continueSession(input.sessionId, { force: true })
              .catch((err: unknown) => {
                console.error(
                  "[user-shell] autoContinue after shell finished failed:",
                  err,
                );
              });
          }
        }

        resolve({
          ok: status === "done",
          runId,
          command,
          cwd,
          status,
          stdout: stdoutBuf,
          stderr: stderrBuf,
          output: combinedBuf,
          exitCode: effectiveExitCode,
          durationMs,
          includeInContext: effectiveInclude,
          sentToModel: stored.sentToModel,
          ...(cancelled ? { cancelled: true } : {}),
          ...(truncated ? { truncated: true } : {}),
        });
      };

      child.once("error", (err) => {
        void finalize(1, err);
      });
      child.once("close", (code) => {
        void finalize(code);
      });
    });

    activeEntry = {
      runId,
      sessionId: input.sessionId,
      command,
      cwd,
      startedAt,
      includeInContext,
      cancelled: false,
      timedOut: false,
      child,
      done,
    };
    this.activeByRunId.set(runId, activeEntry);

    if (!wait) {
      return {
        ok: true,
        started: true,
        runId,
        command,
        cwd,
        status: "running",
        stdout: "",
        stderr: "",
        output: "",
        exitCode: null,
        durationMs: 0,
        includeInContext,
        sentToModel: false,
      };
    }

    return done;
  }

  private terminateChild(entry: ActiveShellExecution): void {
    const pid = entry.child.pid;
    if (!pid) {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        // Ignore already-exited child
      }
      return;
    }
    if (process.platform === "win32") {
      try {
        spawn("taskkill", ["/T", "/F", "/PID", String(pid)], {
          stdio: "ignore",
        }).unref();
      } catch {
        try {
          entry.child.kill();
        } catch {
          // Ignore
        }
      }
      return;
    }
    try {
      process.kill(-pid, "SIGTERM");
    } catch {
      try {
        entry.child.kill("SIGTERM");
      } catch {
        // Ignore
      }
    }
    if (entry.killTimer === undefined) {
      entry.killTimer = setTimeout(() => {
        entry.killTimer = undefined;
        try {
          process.kill(-pid, "SIGKILL");
        } catch {
          try {
            entry.child.kill("SIGKILL");
          } catch {
            // Ignore
          }
        }
      }, KILL_GRACE_MS);
      entry.killTimer.unref?.();
    }
  }

  abortShell(
    sessionId: string,
    runId?: string,
  ): { readonly ok: true; readonly abortedRunIds: readonly string[] } {
    const aborted: string[] = [];
    for (const entry of this.activeByRunId.values()) {
      if (entry.sessionId !== sessionId) continue;
      if (runId && entry.runId !== runId) continue;
      entry.cancelled = true;
      aborted.push(entry.runId);
      this.terminateChild(entry);
    }
    return { ok: true, abortedRunIds: aborted };
  }

  async setContextVisibility(input: {
    readonly sessionId: string;
    readonly runId: string;
    readonly includeInContext: boolean;
  }): Promise<{
    readonly ok: true;
    readonly sessionId: string;
    readonly runId: string;
    readonly includeInContext: boolean;
    readonly sentToModel: boolean;
  }> {
    const active = this.activeByRunId.get(input.runId);
    if (active && active.sessionId === input.sessionId) {
      active.includeInContext = input.includeInContext;
      const payload: SessionShellUpdatedPayload = {
        sessionId: input.sessionId,
        runId: input.runId,
        includeInContext: input.includeInContext,
        sentToModel: false,
      };
      await this.appendAndEmit(
        SESSION_SHELL_UPDATED_TOPIC,
        input.sessionId,
        payload,
      );
      return { ok: true, ...payload };
    }

    const map = await this.ensureHydrated(input.sessionId);
    const run = map.get(input.runId);
    if (!run) {
      throw new AppError(
        "SHELL_RUN_NOT_FOUND",
        -32004,
        `Shell execution "${input.runId}" not found in session "${input.sessionId}"`,
        { sessionId: input.sessionId, runId: input.runId },
      );
    }
    if (run.blocked) {
      throw new AppError(
        "SHELL_RUN_BLOCKED",
        -32000,
        "Blocked shell commands cannot be added to model context",
        { sessionId: input.sessionId, runId: input.runId },
      );
    }
    if (run.sentToModel && !input.includeInContext) {
      throw new AppError(
        "SHELL_ALREADY_SENT",
        -32000,
        "This shell execution has already been delivered to the model context",
        { sessionId: input.sessionId, runId: input.runId },
      );
    }

    run.includeInContext = input.includeInContext;
    const payload: SessionShellUpdatedPayload = {
      sessionId: input.sessionId,
      runId: run.runId,
      includeInContext: run.includeInContext,
      sentToModel: run.sentToModel,
    };
    await this.appendAndEmit(
      SESSION_SHELL_UPDATED_TOPIC,
      input.sessionId,
      payload,
    );
    return { ok: true, ...payload };
  }

  markFreshSession(sessionId: string): void {
    this.hydratedSessions.add(sessionId);
  }

  hasPendingContextRunsOrUnhydrated(sessionId: string): boolean {
    if (this.hasPendingContextRunsSync(sessionId)) {
      return true;
    }
    if (!this.getStore()) {
      return false;
    }
    return !this.hydratedSessions.has(sessionId);
  }

  hasPendingContextRunsSync(sessionId: string): boolean {
    const map = this.runsBySession.get(sessionId);
    if (!map) return false;
    for (const run of map.values()) {
      if (run.includeInContext && !run.sentToModel && !run.blocked) {
        return true;
      }
    }
    return false;
  }

  async peekPendingContextRuns(
    sessionId: string,
  ): Promise<readonly StoredUserShellRun[]> {
    const map = await this.ensureHydrated(sessionId);
    const pending: StoredUserShellRun[] = [];
    for (const run of map.values()) {
      if (run.includeInContext && !run.sentToModel && !run.blocked) {
        pending.push({ ...run });
      }
    }
    pending.sort((a, b) => a.startedAt - b.startedAt);
    return pending;
  }

  async consumePendingContextRuns(
    sessionId: string,
  ): Promise<readonly StoredUserShellRun[]> {
    const map = await this.ensureHydrated(sessionId);
    const pending: StoredUserShellRun[] = [];
    for (const run of map.values()) {
      if (run.includeInContext && !run.sentToModel && !run.blocked) {
        run.sentToModel = true;
        pending.push({ ...run });
      }
    }
    pending.sort((a, b) => a.startedAt - b.startedAt);
    for (const run of pending) {
      const payload: SessionShellUpdatedPayload = {
        sessionId,
        runId: run.runId,
        includeInContext: true,
        sentToModel: true,
      };
      await this.appendAndEmit(SESSION_SHELL_UPDATED_TOPIC, sessionId, payload);
    }
    return pending;
  }

  dispose(): void {
    for (const entry of this.activeByRunId.values()) {
      entry.cancelled = true;
      this.terminateChild(entry);
    }
    this.activeByRunId.clear();
  }
}
