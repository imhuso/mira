import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { promisify } from "node:util";
import type {
  AgentRuntime,
  ApprovalRequestId,
  Decision,
  Disposable,
  ModelInfo,
  ModelRef,
  PermissionMode,
  RuntimeAddToTurnOptions,
  RuntimeAddToTurnResult,
  RuntimeCapabilities,
  RuntimeContextFile,
  RuntimeDescriptor,
  RuntimeEvent,
  RuntimeManagedInstallSpec,
  RuntimeMcpServerSpec,
  RuntimeModelProvider,
  RuntimePlatformAsset,
  RuntimePlatformKey,
  RuntimeRewindResult,
  RuntimeSession,
  RuntimeSessionTool,
  RuntimeSource,
  SessionCompactionResult,
  SessionOptions,
  SessionRef,
  ThinkingLevel,
  ToolClass,
  ToolPermissionEvaluator,
  TurnContext,
  TurnContextValue,
  UserInput,
} from "@mira/runtime-api";
import type { StorageArea } from "@mira/storage-api";
import { AsyncEventQueue } from "./async-queue.ts";
import {
  buildDimModelBinding,
  type DimModelBinding,
} from "./model-config.ts";
import {
  DimAppServerClient,
  type DimRpcNotification,
} from "./rpc-client.ts";
import {
  DEFAULT_MIN_DIM_VERSION,
  isDimVersionCompatible,
  parseDimVersion,
} from "./version.ts";
import { createDimStorageArea } from "./storage-area.ts";

const execFileAsync = promisify(execFile);

export function defaultMiraDimHome(): string {
  const miraHome = process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
  return path.join(miraHome, "runtimes", "dim");
}

export const DEFAULT_MIRA_DIM_HOME = defaultMiraDimHome();

export const DIM_LOCKED_VERSION = "0.1.0-alpha.31";

export const DIM_MANAGED_PLATFORMS: Readonly<
  Record<RuntimePlatformKey, RuntimePlatformAsset>
> = {
  "darwin-arm64": {
    url: `https://registry.npmjs.org/dimcode-darwin-arm64/-/dimcode-darwin-arm64-${DIM_LOCKED_VERSION}.tgz`,
    integrity:
      "sha512-Q+BtDVgiEG1X3zan2mLWc5DuJQkqA5QakJ/24VkuLVnC8EJtsKrsuoSfXiL0OKpgMrGdAoKPYho7car0CqV+cQ==",
    archive: "tgz",
    stripComponents: 1,
    executable: "bin/dimcode",
  },
  "darwin-x64": {
    url: `https://registry.npmjs.org/dimcode-darwin-x64/-/dimcode-darwin-x64-${DIM_LOCKED_VERSION}.tgz`,
    integrity:
      "sha512-oNIYmdwLJdCGk6AAu9Ye0foXSowCaCDGIFb2XFN4vkXEdLQ9FeffgdGnrLCiGfXkltj67o3kTFxhQbdi8FcN+A==",
    archive: "tgz",
    stripComponents: 1,
    executable: "bin/dimcode",
  },
  "linux-x64": {
    url: `https://registry.npmjs.org/dimcode-linux-x64/-/dimcode-linux-x64-${DIM_LOCKED_VERSION}.tgz`,
    integrity:
      "sha512-sE1PSgd41lwYth9R8kgou+qTyPnVlhmJhPMLleMYWf9tM9Z3JUxZBRSMsrrhwvwwDRRwagGRqmnb87ZwcwX6kg==",
    archive: "tgz",
    stripComponents: 1,
    executable: "bin/dimcode",
  },
  "linux-arm64": {
    url: `https://registry.npmjs.org/dimcode-linux-arm64/-/dimcode-linux-arm64-${DIM_LOCKED_VERSION}.tgz`,
    integrity:
      "sha512-MpVHh1+Xfzlm5iIzy449xX0ifYU9IBxG7fGmkkOK4gvB9/zMP0eaUMgZcNsI0fVO6QBI1RwNAzuC0t0RWoRCcg==",
    archive: "tgz",
    stripComponents: 1,
    executable: "bin/dimcode",
  },
  "win32-x64": {
    url: `https://registry.npmjs.org/dimcode-windows-x64/-/dimcode-windows-x64-${DIM_LOCKED_VERSION}.tgz`,
    integrity:
      "sha512-VW7WMAsDQBxnHYMr4S/jKXovD5lAiBZVPQDTflkVe6yWdBDDo9APG1EwlpXSSjWB7YGlsmc9+JdOQrCEEueaRQ==",
    archive: "tgz",
    stripComponents: 1,
    executable: "bin/dimcode.exe",
  },
  "win32-arm64": {
    url: `https://registry.npmjs.org/dimcode-windows-arm64/-/dimcode-windows-arm64-${DIM_LOCKED_VERSION}.tgz`,
    integrity:
      "sha512-6UH5IJ2Zeyqg/r5ONSn6O8/oNCb5iGVsAT0pwsRES30Lnx4oCpiWwyhbjTP3hWtDb+hbgm2yrW3ZAvY8L804xw==",
    archive: "tgz",
    stripComponents: 1,
    executable: "bin/dimcode.exe",
  },
};

export const DIM_CAPABILITIES: RuntimeCapabilities = {
  subagents: true,
  sessionResume: true,
  thinkingStream: true,
  approvalCallback: true,
  mcp: true,
  modelSwitching: true,
  modelProviders: true,
  costTracking: true,
  rewind: "fork",
  steer: true,
  listModels: true,
  modelSwitchInTurn: true,
  addToTurn: true,
  addToTurnAttachments: false,
  permissionModes: ["review", "default", "auto", "turbo"],
  inProcessTools: false,
  builtinToolsOverridable: false,
  contextShake: false,
  turnContext: false,
  resumeAfterFailure: true,
};

export const DIM_SUPPORTED_APIS: readonly string[] = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
];

export interface DimCommandProbeResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly code?: string | number | null;
}

export type DimCommandRunner = (
  command: string,
  args: readonly string[],
  timeoutMs?: number,
) => Promise<DimCommandProbeResult>;

export interface DimRuntimeOptions {
  /** Custom external executable path (switches source to `"external"`). */
  readonly command?: string;
  /** Extra prefix arguments before `app-server` / `--version` (useful in tests). */
  readonly commandArgs?: readonly string[];
  /** Isolated Dim home directory (defaults to `~/.mira/runtimes/dim`). */
  readonly homeDir?: string;
  /** Override Unix socket path (defaults to `<homeDir>/rust/mira-app-server.sock`). */
  readonly socketPath?: string;
  /** Minimum compatible Dim version (defaults to `0.0.0-alpha.29`). */
  readonly minVersion?: string;
  /** Locked managed Dim version (defaults to `DIM_LOCKED_VERSION`). */
  readonly lockedVersion?: string;
  /** Override platform assets map (useful in tests). */
  readonly platforms?: Partial<Record<RuntimePlatformKey, RuntimePlatformAsset>>;
  /** Override detected platform key (useful in tests). */
  readonly platformKey?: RuntimePlatformKey;
  /** Optional command runner seam for deterministic unit testing. */
  readonly runCommand?: DimCommandRunner;
}

export type DimPermissionPreset = "read-only" | "workspace-write" | "full-access";

export function mapDimPermissionPreset(mode: PermissionMode): DimPermissionPreset {
  switch (mode) {
    case "review":
      return "read-only";
    case "default":
    case "auto":
      return "workspace-write";
    case "turbo":
      return "full-access";
  }
}

const READ_ONLY_ACTION_RE =
  /(?:^|[^a-z])(read|grep|glob|find|list|ls|search|view|inspect|lsp|report_outcome|yield|todo)(?:[^a-z]|$)|^mcp_mira_tools_(?:repo|yiel|todo|read|grep|glob|lsp)/i;
const WORKSPACE_WRITE_ACTION_RE =
  /(?:^|[^a-z])(write|edit|patch|create|modify|file)(?:[^a-z]|$)/i;
const NETWORK_ACTION_RE =
  /(?:^|[^a-z])(web_fetch|web_search|fetch|http|search_web)(?:[^a-z]|$)/i;
const SPAWN_ACTION_RE =
  /(?:^|[^a-z])(subagent|spawn|delegate|task|agent)(?:[^a-z]|$)/i;
const EXEC_ACTION_RE =
  /(?:^|[^a-z])(bash|shell|exec|command|powershell|terminal)(?:[^a-z]|$)/i;

function extractDimTargetPaths(
  detail: unknown,
): string[] {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) {
    return [];
  }
  const rec = detail as Record<string, unknown>;
  const paths: string[] = [];
  for (const key of [
    "path",
    "file_path",
    "filePath",
    "target_file",
    "targetFile",
    "dir",
    "directory",
    "search_path",
    "searchPath",
    "search_dir",
    "searchDir",
    "root",
    "cwd",
    "file",
    "url",
    "uri",
  ]) {
    const val = rec[key];
    if (typeof val === "string" && val.length > 0) {
      paths.push(val);
    }
  }
  if (Array.isArray(rec.paths)) {
    for (const item of rec.paths) {
      if (typeof item === "string" && item.length > 0) {
        paths.push(item);
      }
    }
  }
  if (Array.isArray(rec.edits)) {
    for (const edit of rec.edits) {
      if (edit && typeof edit === "object") {
        const p = (edit as Record<string, unknown>).path;
        if (typeof p === "string" && p.length > 0) {
          paths.push(p);
        }
      }
    }
  }
  return paths;
}

function isDimPathInsideAllowedRoot(
  allowedRoot: string,
  resolvedTarget: string,
): boolean {
  const root = path.resolve(allowedRoot);
  const rel = path.relative(root, resolvedTarget);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return false;
  }
  if (rel.split(path.sep).includes(".git")) {
    return false;
  }
  const base = path.basename(resolvedTarget);
  if (base === ".env" || base.startsWith(".env.")) {
    return false;
  }
  return true;
}

export function resolveDimActionToolClass(
  action: string,
  input: Readonly<Record<string, unknown>>,
  injectedTools?: ReadonlyMap<string, RuntimeSessionTool>,
): ToolClass | undefined {
  const normalized = action.trim().toLowerCase();
  if (injectedTools && injectedTools.size > 0) {
    let matched = injectedTools.get(normalized);
    if (!matched && normalized.startsWith("mcp_mira_tools_")) {
      const rest = normalized.slice("mcp_mira_tools_".length);
      for (const [toolName, tool] of injectedTools) {
        if (rest === toolName || rest.startsWith(`${toolName}_`)) {
          matched = tool;
          break;
        }
      }
    }
    if (matched) {
      if (typeof matched.toolClass === "function") {
        return matched.toolClass(input);
      }
      if (matched.toolClass) {
        return matched.toolClass;
      }
      if (matched.readOnlyHint === true) {
        return "read-only";
      }
    }
  }

  if (READ_ONLY_ACTION_RE.test(action)) {
    return "read-only";
  }
  if (WORKSPACE_WRITE_ACTION_RE.test(action)) {
    return "workspace-write";
  }
  if (NETWORK_ACTION_RE.test(action)) {
    return "network";
  }
  if (SPAWN_ACTION_RE.test(action)) {
    return "spawn";
  }
  if (EXEC_ACTION_RE.test(action)) {
    return "exec";
  }
  return undefined;
}

export function autoDecideForDimAutoMode(
  action: string,
  detail: unknown,
  cwd: string,
  allowedWriteRoots: readonly string[] = [],
): Decision | undefined {
  if (
    READ_ONLY_ACTION_RE.test(action) ||
    NETWORK_ACTION_RE.test(action) ||
    SPAWN_ACTION_RE.test(action)
  ) {
    return { kind: "allow", scope: "once" };
  }
  if (WORKSPACE_WRITE_ACTION_RE.test(action)) {
    const targets = extractDimTargetPaths(detail);
    if (targets.length > 0) {
      const baseRoot = path.resolve(cwd);
      const allRoots = [
        baseRoot,
        ...allowedWriteRoots.map((r) => path.resolve(r)),
      ];
      const allConfined = targets.every((rawTarget) => {
        const resolved = path.resolve(baseRoot, rawTarget);
        return allRoots.some((allowed) =>
          isDimPathInsideAllowedRoot(allowed, resolved),
        );
      });
      if (allConfined) {
        return { kind: "allow", scope: "once" };
      }
    }
  }
  return undefined;
}

async function defaultRunCommand(
  command: string,
  args: readonly string[],
  timeoutMs = 5000,
): Promise<DimCommandProbeResult> {
  try {
    const { stdout, stderr } = await execFileAsync(command, [...args], {
      timeout: timeoutMs,
      encoding: "utf8",
    });
    return { ok: true, stdout: stdout ?? "", stderr: stderr ?? "" };
  } catch (err: unknown) {
    const e = err as {
      code?: string | number;
      stdout?: string;
      stderr?: string;
    };
    return {
      ok: false,
      stdout: e.stdout ?? "",
      stderr: e.stderr ?? "",
      code: e.code,
    };
  }
}

function buildAppendSystemPrompt(
  systemPrompt?: string,
  contextFiles?: readonly RuntimeContextFile[],
): string | undefined {
  const parts: string[] = [];
  if (systemPrompt && systemPrompt.trim().length > 0) {
    parts.push(systemPrompt.trim());
  }
  if (contextFiles && contextFiles.length > 0) {
    for (const f of contextFiles) {
      parts.push(`<context_file path="${f.path}">\n${f.content}\n</context_file>`);
    }
  }
  return parts.length > 0 ? parts.join("\n\n") : undefined;
}

/** `hello.features` entry under which Dim accepts `session.submit { turnContext }`. */
export const DIM_TURN_CONTEXT_FEATURE = "session.turn_context";

/**
 * Normalizes ephemeral per-turn context for Dim `session.submit` RPC without
 * concatenating it into `text` (preserving clean session history) and without
 * mutating the system prompt.
 */
export function normalizeDimTurnContext(
  turnContext: TurnContext | undefined,
): Readonly<Record<string, TurnContextValue>> | undefined {
  if (!turnContext) return undefined;
  const out: Record<string, TurnContextValue> = {};
  let hasAny = false;
  for (const [key, val] of Object.entries(turnContext)) {
    if (val === undefined) continue;
    out[key] = Array.isArray(val) ? [...val] : val;
    hasAny = true;
  }
  return hasAny ? out : undefined;
}

interface RegisteredProviderEntry {
  readonly provider: RuntimeModelProvider;
  readonly sourceId: string;
  disposed: boolean;
}

interface PendingQuestion {
  readonly callId: string;
  readonly requestId: string;
}

interface TurnStreamState {
  readonly queue: AsyncEventQueue<RuntimeEvent>;
  readonly emittedTextLenByReq: Map<string, number>;
  readonly emittedThinkingLenByReq: Map<string, number>;
  readonly toolInputByCallId: Map<string, { name: string; input: unknown }>;
  settled: boolean;
}

function isDimSensitiveRelativePath(relReal: string, base: string): boolean {
  const segs = relReal.split(path.sep);
  if (
    segs.includes(".git") ||
    segs.includes(".ssh") ||
    segs.includes(".aws") ||
    segs.includes(".gnupg")
  ) {
    return true;
  }
  const lower = base.toLowerCase();
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower === ".npmrc" ||
    lower === ".netrc" ||
    lower === ".git-credentials" ||
    lower === "credentials.json" ||
    lower === "id_rsa" ||
    lower === "id_ed25519" ||
    lower === "id_ecdsa" ||
    lower === "id_dsa" ||
    lower.startsWith("id_rsa.") ||
    lower.startsWith("id_ed25519.") ||
    lower.endsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.endsWith(".p12") ||
    lower.endsWith(".pfx")
  );
}

function isDimInjectedAction(
  action: string,
  injectedTools: ReadonlyMap<string, RuntimeSessionTool>,
): boolean {
  const normalized = action.trim().toLowerCase();
  if (injectedTools.has(normalized)) return true;
  if (normalized.startsWith("mcp_mira_tools_")) {
    const rest = normalized.slice("mcp_mira_tools_".length);
    for (const toolName of injectedTools.keys()) {
      if (rest === toolName || rest.startsWith(`${toolName}_`)) {
        return true;
      }
    }
  }
  return false;
}

function isDimReadPathConfinedToRoot(
  rootDir: string,
  rawTarget: string,
): boolean {
  const trimmed = rawTarget.trim();
  if (!trimmed || trimmed.includes("\0")) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) return false;
  if (trimmed === "~" || trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return false;
  }
  const lexicalRoot = path.resolve(rootDir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(lexicalRoot);
  } catch {
    return false;
  }
  const lexicalTarget = path.resolve(lexicalRoot, trimmed);
  const relLex = path.relative(lexicalRoot, lexicalTarget);
  const relRealBase = path.relative(realRoot, lexicalTarget);
  const lexOk = !relLex.startsWith("..") && !path.isAbsolute(relLex);
  const realBaseOk = !relRealBase.startsWith("..") && !path.isAbsolute(relRealBase);
  if (!lexOk && !realBaseOk) return false;
  let realTarget: string;
  try {
    realTarget = fs.realpathSync(lexicalTarget);
  } catch {
    return false;
  }
  const relReal = path.relative(realRoot, realTarget);
  if (relReal.startsWith("..") || path.isAbsolute(relReal)) return false;
  if (isDimSensitiveRelativePath(relReal, path.basename(realTarget))) return false;
  return true;
}

class DimRuntimeSession implements RuntimeSession {
  ref: SessionRef;
  private readonly runtime: DimRuntime;
  private sessionId: string;
  private branchId: string;
  private readonly cwd: string;
  private readonly allowedWriteRoots: readonly string[];
  private readonly untrustedOrigin: boolean;
  private readonly injectedTools: ReadonlyMap<string, RuntimeSessionTool>;
  private readonly evaluateToolPermission?: ToolPermissionEvaluator;
  private currentModel?: ModelRef;
  private permissionMode: PermissionMode;
  private initialSequence: number;
  private readonly turnEndSequences: number[] = [];
  private activeTurn?: TurnStreamState;
  private readonly pendingApprovals = new Map<string, string>();
  private readonly pendingQuestions = new Map<string, PendingQuestion>();
  private readonly sessionAllowedTools = new Set<string>();
  private addToTurnSeq = 0;
  private disposed = false;

  constructor(
    runtime: DimRuntime,
    params: {
      readonly sessionId: string;
      readonly branchId: string;
      readonly cwd: string;
      readonly allowedWriteRoots?: readonly string[];
      readonly untrustedOrigin?: boolean;
      readonly tools?: readonly RuntimeSessionTool[];
      readonly evaluateToolPermission?: ToolPermissionEvaluator;
      readonly model?: ModelRef;
      readonly permissionMode: PermissionMode;
      readonly initialSequence: number;
      readonly turnEndSequences?: readonly number[];
    },
  ) {
    this.runtime = runtime;
    this.sessionId = params.sessionId;
    this.branchId = params.branchId;
    this.cwd = params.cwd;
    this.allowedWriteRoots = params.allowedWriteRoots ?? [];
    this.untrustedOrigin = params.untrustedOrigin === true;
    this.injectedTools = new Map(
      (params.tools ?? []).map((t) => [t.name.trim().toLowerCase(), t]),
    );
    this.evaluateToolPermission = params.evaluateToolPermission;
    this.currentModel = params.model;
    this.permissionMode = params.permissionMode;
    this.initialSequence = params.initialSequence;
    if (params.turnEndSequences) {
      this.turnEndSequences.push(...params.turnEndSequences);
    }
    this.ref = {
      runtimeId: runtime.id,
      sessionId: params.sessionId,
      cwd: params.cwd,
    };
  }

  get id(): string {
    return this.sessionId;
  }

  get isTurnActive(): boolean {
    return this.activeTurn !== undefined && !this.activeTurn.settled;
  }

  async reattach(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const attached = (await this.runtime.client.request("session.attach", {
      sessionId: this.sessionId,
    })) as {
      defaultBranch?: { branchId?: string };
    };
    if (attached?.defaultBranch?.branchId) {
      this.branchId = attached.defaultBranch.branchId;
    }
  }

  handleNotification(notice: DimRpcNotification): void {
    const params = notice.params;
    if (!params || params.sessionId !== this.sessionId) {
      return;
    }

    if (notice.method === "approval.request") {
      this.handleApprovalRequest(params);
      return;
    }

    const turn = this.activeTurn;
    if (!turn || turn.settled) {
      return;
    }

    if (notice.method === "session.model.progress") {
      this.handleModelProgress(turn, params);
      return;
    }

    if (notice.method === "session.event") {
      const event = params.event as Record<string, unknown> | undefined;
      if (event) {
        this.handleSessionEvent(turn, event);
      }
      return;
    }
  }

  private readonly preparedApprovals = new WeakSet<object>();

  private handleApprovalRequest(params: Record<string, unknown>): void {
    const requestId =
      typeof params.requestId === "string" ? params.requestId : "";
    if (!requestId) {
      return;
    }
    const call =
      params.call && typeof params.call === "object"
        ? (params.call as Record<string, unknown>)
        : {};
    const toolObj =
      params.tool && typeof params.tool === "object"
        ? (params.tool as Record<string, unknown>)
        : {};
    const lastToolCall =
      this.activeTurn && this.activeTurn.toolInputByCallId.size > 0
        ? [...this.activeTurn.toolInputByCallId.values()].at(-1)
        : undefined;
    const action =
      (typeof call.name === "string" && call.name) ||
      (typeof call.toolName === "string" && call.toolName) ||
      (typeof call.tool === "string" && call.tool) ||
      (typeof toolObj.name === "string" && toolObj.name) ||
      (typeof params.toolName === "string" && params.toolName) ||
      (typeof params.name === "string" && params.name) ||
      (typeof params.tool === "string" && params.tool) ||
      lastToolCall?.name ||
      "tool";
    const input =
      call.input && typeof call.input === "object"
        ? (call.input as Record<string, unknown>)
        : toolObj.input && typeof toolObj.input === "object"
          ? (toolObj.input as Record<string, unknown>)
          : params.input && typeof params.input === "object"
            ? (params.input as Record<string, unknown>)
            : lastToolCall?.input && typeof lastToolCall.input === "object"
              ? (lastToolCall.input as Record<string, unknown>)
              : {};
    const reason = typeof params.reason === "string" ? params.reason : undefined;
    const normalizedAction = action.trim().toLowerCase();

    const respondAuto = (decision: "allow" | "deny"): void => {
      void this.runtime.client
        .request("approval.respond", {
          sessionId: this.sessionId,
          branchId: this.branchId,
          requestId,
          decision,
        })
        .catch(() => {});
    };

    const toolAllowlisted = this.sessionAllowedTools.has(normalizedAction);

    const preparing = this.evaluateToolPermission?.prepare?.(input);
    // A second pass must not wait again, even if the parser failed.
    if (preparing && !this.preparedApprovals.has(params)) {
      this.preparedApprovals.add(params);
      void preparing
        .then(() => {
          if (this.disposed) {
            return;
          }
          this.handleApprovalRequest(params);
        })
        .catch(() => {
          if (this.disposed) {
            return;
          }
          this.handleApprovalRequest(params);
        });
      return;
    }

    if (this.untrustedOrigin) {
      const toolClass = resolveDimActionToolClass(
        action,
        input,
        this.injectedTools,
      );
      if (toolClass === "read-only") {
        const isInjected = isDimInjectedAction(action, this.injectedTools);
        const targets = extractDimTargetPaths(input);
        if (
          (!isInjected && targets.length === 0) ||
          targets.some((t) => !isDimReadPathConfinedToRoot(this.cwd, t))
        ) {
          respondAuto("deny");
          return;
        }
      }
    }

    if (this.evaluateToolPermission) {
      const toolClass = resolveDimActionToolClass(
        action,
        input,
        this.injectedTools,
      );
      const needsApproval = this.evaluateToolPermission({
        mode: this.permissionMode,
        cwd: this.cwd,
        allowedWriteRoots: this.allowedWriteRoots,
        toolName: action,
        ...(toolClass !== undefined ? { toolClass } : {}),
        input,
        toolAllowlisted,
      });
      if (!needsApproval) {
        respondAuto("allow");
        return;
      }
    } else {
      if (this.permissionMode === "turbo") {
        respondAuto("allow");
        return;
      }
      if (this.permissionMode !== "review" && toolAllowlisted) {
        respondAuto("allow");
        return;
      }

      if (this.permissionMode === "default" && READ_ONLY_ACTION_RE.test(action)) {
        respondAuto("allow");
        return;
      }

      if (this.permissionMode === "auto") {
        const autoDecision = autoDecideForDimAutoMode(
          action,
          input,
          this.cwd,
          this.allowedWriteRoots,
        );
        if (autoDecision) {
          respondAuto(autoDecision.kind === "allow" ? "allow" : "deny");
          return;
        }
      }
    }

    const turn = this.activeTurn;
    if (turn && !turn.settled) {
      this.pendingApprovals.set(requestId, normalizedAction);
      turn.queue.push({
        type: "approval.request",
        id: requestId,
        action,
        detail: {
          ...input,
          ...(reason ? { reason } : {}),
        },
      });
    }
  }

  private handleModelProgress(
    turn: TurnStreamState,
    params: Record<string, unknown>,
  ): void {
    const requestId =
      typeof params.requestId === "string" ? params.requestId : "__default__";

    if (typeof params.text === "string" && params.text.length > 0) {
      const textOffset =
        typeof params.textOffset === "number" ? params.textOffset : 0;
      const totalLen = textOffset + params.text.length;
      const prevLen = turn.emittedTextLenByReq.get(requestId) ?? 0;
      if (totalLen > prevLen) {
        const sliceStart = Math.max(0, prevLen - textOffset);
        const delta = params.text.slice(sliceStart);
        if (delta.length > 0) {
          turn.queue.push({ type: "text.delta", text: delta });
        }
        turn.emittedTextLenByReq.set(requestId, totalLen);
      }
    }

    if (typeof params.thinking === "string" && params.thinking.length > 0) {
      const thinkingOffset =
        typeof params.thinkingOffset === "number" ? params.thinkingOffset : 0;
      const totalLen = thinkingOffset + params.thinking.length;
      const prevLen = turn.emittedThinkingLenByReq.get(requestId) ?? 0;
      if (totalLen > prevLen) {
        const sliceStart = Math.max(0, prevLen - thinkingOffset);
        const delta = params.thinking.slice(sliceStart);
        if (delta.length > 0) {
          turn.queue.push({ type: "thinking.delta", text: delta });
        }
        turn.emittedThinkingLenByReq.set(requestId, totalLen);
      }
    }
  }

  private handleSessionEvent(
    turn: TurnStreamState,
    event: Record<string, unknown>,
  ): void {
    const evType = typeof event.type === "string" ? event.type : "";
    const evName = typeof event.name === "string" ? event.name : "";
    const sequence = typeof event.sequence === "number" ? event.sequence : undefined;
    const data =
      event.data && typeof event.data === "object"
        ? (event.data as Record<string, unknown>)
        : {};
    const requestId =
      typeof data.request_id === "string"
        ? data.request_id
        : typeof data.requestId === "string"
          ? data.requestId
          : "__default__";

    if (evType === "step" && evName === "text") {
      if (typeof data.delta === "string") {
        if (data.delta.length > 0) {
          turn.queue.push({ type: "text.delta", text: data.delta });
          const prevLen = turn.emittedTextLenByReq.get(requestId) ?? 0;
          turn.emittedTextLenByReq.set(requestId, prevLen + data.delta.length);
        }
      } else if (typeof data.text === "string" && data.text.length > 0) {
        const prevLen = turn.emittedTextLenByReq.get(requestId) ?? 0;
        if (data.text.length > prevLen) {
          turn.queue.push({
            type: "text.delta",
            text: data.text.slice(prevLen),
          });
          turn.emittedTextLenByReq.set(requestId, data.text.length);
        }
      }
      return;
    }

    if (evType === "step" && evName === "thinking") {
      if (typeof data.delta === "string") {
        if (data.delta.length > 0) {
          turn.queue.push({ type: "thinking.delta", text: data.delta });
          const prevLen = turn.emittedThinkingLenByReq.get(requestId) ?? 0;
          turn.emittedThinkingLenByReq.set(
            requestId,
            prevLen + data.delta.length,
          );
        }
      } else if (typeof data.text === "string" && data.text.length > 0) {
        const prevLen = turn.emittedThinkingLenByReq.get(requestId) ?? 0;
        if (data.text.length > prevLen) {
          turn.queue.push({
            type: "thinking.delta",
            text: data.text.slice(prevLen),
          });
          turn.emittedThinkingLenByReq.set(requestId, data.text.length);
        }
      }
      return;
    }

    if (evType === "step" && evName === "tool-call") {
      const callObj =
        data.call && typeof data.call === "object"
          ? (data.call as Record<string, unknown>)
          : undefined;
      const callId =
        typeof data.call_id === "string"
          ? data.call_id
          : typeof data.callId === "string"
            ? data.callId
            : typeof data.id === "string"
              ? data.id
              : typeof callObj?.id === "string"
                ? callObj.id
                : `call-${Date.now()}`;
      const name =
        typeof data.name === "string"
          ? data.name
          : typeof data.tool_name === "string"
            ? data.tool_name
            : typeof data.tool === "string"
              ? data.tool
              : typeof callObj?.name === "string"
                ? callObj.name
                : "tool";
      const input = data.input ?? data.arguments ?? callObj?.input ?? {};
      turn.toolInputByCallId.set(callId, { name, input });
      turn.queue.push({ type: "tool.start", id: callId, name, input });

      if (name === "ask_user") {
        this.pendingQuestions.set(callId, { callId, requestId });
        turn.queue.push({
          type: "approval.request",
          id: callId,
          action: "ask_user",
          detail: input,
        });
      }
      return;
    }

    if (evType === "step" && evName === "tool-result") {
      const callId =
        typeof data.call_id === "string"
          ? data.call_id
          : typeof data.callId === "string"
            ? data.callId
            : typeof data.id === "string"
              ? data.id
              : "";
      this.pendingQuestions.delete(callId);
      const isError = data.is_error === true || data.isError === true;
      const output = data.output ?? data.content ?? data.result ?? "";
      const errorText = isError
        ? typeof output === "string"
          ? output
          : JSON.stringify(output)
        : undefined;
      turn.queue.push({
        type: "tool.end",
        id: callId,
        output,
        ...(errorText ? { error: errorText } : {}),
      });

      if (!isError) {
        const meta = turn.toolInputByCallId.get(callId);
        if (meta && WORKSPACE_WRITE_ACTION_RE.test(meta.name)) {
          const rec =
            meta.input && typeof meta.input === "object"
              ? (meta.input as Record<string, unknown>)
              : undefined;
          const seenPaths = new Set<string>();
          const pushPath = (raw: string | undefined) => {
            const cleaned = raw?.trim().replace(/#[a-fA-F0-9]{4}$/, "").trim();
            if (
              !cleaned ||
              cleaned === "/dev/null" ||
              /^(?:agent|proc|mira|mira-dev|session):\/\//i.test(cleaned) ||
              seenPaths.has(cleaned)
            ) {
              return;
            }
            seenPaths.add(cleaned);
            turn.queue.push({ type: "file.changed", path: cleaned });
          };
          const patchSource =
            typeof rec?.patch === "string"
              ? rec.patch
              : typeof rec?.input === "string"
                ? rec.input
                : undefined;
          if (patchSource) {
            for (const m of patchSource.matchAll(
              /^\s*\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]\s*$/gm,
            )) {
              const seg = m[1] ?? "";
              const arrow = seg.indexOf("->");
              pushPath(arrow >= 0 ? seg.slice(arrow + 2) : seg);
            }
          }
          const directPath =
            typeof rec?.path === "string"
              ? rec.path
              : typeof rec?.file_path === "string"
                ? rec.file_path
                : typeof rec?.filePath === "string"
                  ? rec.filePath
                  : undefined;
          pushPath(directPath);
        }
      }
      return;
    }

    if (evType === "model" && evName === "usage") {
      const usage =
        data.usage && typeof data.usage === "object"
          ? (data.usage as Record<string, unknown>)
          : data;
      const inputTokens =
        typeof usage.promptTokens === "number"
          ? usage.promptTokens
          : typeof usage.inputTokens === "number"
            ? usage.inputTokens
            : 0;
      const outputTokens =
        typeof usage.completionTokens === "number"
          ? usage.completionTokens
          : typeof usage.outputTokens === "number"
            ? usage.outputTokens
            : 0;
      const cacheReadTokens =
        typeof usage.cacheReadTokens === "number"
          ? usage.cacheReadTokens
          : undefined;
      const reasoningTokens =
        typeof usage.reasoningTokens === "number"
          ? usage.reasoningTokens
          : undefined;
      const cacheWriteTokens =
        typeof usage.cacheWriteTokens === "number"
          ? usage.cacheWriteTokens
          : undefined;
      const modelCost = this.runtime.getModelCost(this.currentModel);
      let computedCost: number | undefined;
      if (modelCost) {
        const inputRate = modelCost.input ?? 0;
        const outputRate = modelCost.output ?? 0;
        const cacheReadRate = modelCost.cacheRead ?? 0;
        const cacheWriteRate = modelCost.cacheWrite ?? 0;
        computedCost =
          (inputTokens * inputRate +
            outputTokens * outputRate +
            (cacheReadTokens ?? 0) * cacheReadRate +
            (cacheWriteTokens ?? 0) * cacheWriteRate) /
          1_000_000;
      }
      turn.queue.push({
        type: "usage",
        tokens: {
          inputTokens,
          outputTokens,
          ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
          ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
          ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
        },
        ...(computedCost !== undefined ? { cost: computedCost } : {}),
      });
      return;
    }

    if (
      evName === "context_compaction" ||
      evType === "compaction" ||
      evName === "compaction"
    ) {
      const automatic = data.automatic !== false;
      const phase =
        typeof data.phase === "string"
          ? data.phase
          : typeof data.status === "string"
            ? data.status
            : evName;
      if (phase === "start" || phase === "started" || phase === "running") {
        turn.queue.push({ type: "compaction.start", automatic });
        return;
      }
      const tokensBefore =
        typeof data.usedTokensBefore === "number"
          ? data.usedTokensBefore
          : typeof data.tokensBefore === "number"
            ? data.tokensBefore
            : undefined;
      const tokensAfter =
        typeof data.usedTokensAfter === "number"
          ? data.usedTokensAfter
          : typeof data.tokensAfter === "number"
            ? data.tokensAfter
            : undefined;
      const summary =
        typeof data.summary === "string" && data.summary.trim()
          ? data.summary.trim()
          : undefined;
      const error =
        typeof data.failureReason === "string" && data.failureReason.trim()
          ? data.failureReason.trim()
          : typeof data.error === "string" && data.error.trim()
            ? data.error.trim()
            : undefined;
      turn.queue.push({
        type: "compaction.end",
        automatic,
        ...(tokensBefore !== undefined ? { tokensBefore } : {}),
        ...(tokensAfter !== undefined ? { tokensAfter } : {}),
        ...(summary !== undefined ? { summary } : {}),
        ...(error !== undefined ? { error } : {}),
      });
      return;
    }

    if (evType === "turn" && evName === "end") {
      if (sequence !== undefined) {
        this.turnEndSequences.push(sequence);
      }
      const status = typeof data.status === "string" ? data.status : "completed";
      const reason: "done" | "aborted" | "error" | "interrupted" =
        status === "completed"
          ? "done"
          : status === "interrupted" || status === "cancelled"
            ? "aborted"
            : "error";
      const errMsg =
        reason === "error"
          ? typeof data.error === "string"
            ? data.error
            : typeof data.reason === "string"
              ? data.reason
              : "Dim turn failed"
          : undefined;
      this.finishTurn(turn, reason, errMsg);
    }
  }

  private finishTurn(
    turn: TurnStreamState,
    reason: "done" | "aborted" | "error" | "interrupted",
    error?: string,
  ): void {
    if (turn.settled) {
      return;
    }
    turn.settled = true;
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();
    if (this.activeTurn === turn) {
      this.activeTurn = undefined;
    }
    turn.queue.push({
      type: "turn.end",
      reason,
      ...(error ? { error } : {}),
    });
    turn.queue.end();
    this.runtime.onSessionTurnSettled();
  }

  async *prompt(input: UserInput): AsyncIterable<RuntimeEvent> {
    if (this.disposed) {
      throw new Error(`Dim session "${this.sessionId}" is disposed`);
    }

    // Only sent when the App Server advertises it: the locked protocol has no
    // per-turn context field, and inlining it into `text` would persist it to history.
    const turnContext = this.runtime.client.features.has(DIM_TURN_CONTEXT_FEATURE)
      ? normalizeDimTurnContext(input.turnContext)
      : undefined;

    // Mid-turn steer: when a turn is already active, submit with mode: "steer".
    if (this.activeTurn && !this.activeTurn.settled) {
      await this.runtime.client.request("session.submit", {
        sessionId: this.sessionId,
        branchId: this.branchId,
        text: input.text,
        mode: "steer",
        ...(turnContext ? { turnContext } : {}),
      });
      yield { type: "turn.end", reason: "done" };
      return;
    }

    const queue = new AsyncEventQueue<RuntimeEvent>();
    const turn: TurnStreamState = {
      queue,
      emittedTextLenByReq: new Map(),
      emittedThinkingLenByReq: new Map(),
      toolInputByCallId: new Map(),
      settled: false,
    };
    this.activeTurn = turn;

    try {
      await this.runtime.client.request("session.submit", {
        sessionId: this.sessionId,
        branchId: this.branchId,
        text: input.text,
        ...(turnContext ? { turnContext } : {}),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      this.finishTurn(turn, "error", msg);
    }

    for await (const ev of queue) {
      yield ev;
    }
  }

  async addToTurn(
    input: UserInput,
    options?: RuntimeAddToTurnOptions,
  ): Promise<RuntimeAddToTurnResult> {
    if (this.disposed) {
      throw new Error(`Dim session "${this.sessionId}" is disposed`);
    }
    if (input.attachments && input.attachments.length > 0) {
      throw new Error(
        "Dim runtime does not support attachments when adding a message to a running turn",
      );
    }
    if (!this.activeTurn || this.activeTurn.settled) {
      return { status: "not_running" };
    }
    const turnContext = this.runtime.client.features.has(DIM_TURN_CONTEXT_FEATURE)
      ? normalizeDimTurnContext(input.turnContext)
      : undefined;
    await this.runtime.client.request("session.submit", {
      sessionId: this.sessionId,
      branchId: this.branchId,
      text: input.text,
      mode: "steer",
      ...(turnContext ? { turnContext } : {}),
    });
    const messageId =
      options?.messageId ?? `dim-add-${++this.addToTurnSeq}-${Date.now()}`;
    return { status: "queued", messageId, emitsConsumedEvent: false };
  }

  private async clearPendingInteractions(): Promise<void> {
    const approvals = [...this.pendingApprovals.keys()];
    const questions = [...this.pendingQuestions.values()];
    this.pendingApprovals.clear();
    this.pendingQuestions.clear();

    if (!this.runtime.client.isConnected) {
      return;
    }

    const tasks: Promise<unknown>[] = [];
    for (const requestId of approvals) {
      tasks.push(
        this.runtime.client
          .request("approval.respond", {
            sessionId: this.sessionId,
            branchId: this.branchId,
            requestId,
            decision: "deny",
          })
          .catch(() => {}),
      );
    }
    for (const question of questions) {
      tasks.push(
        this.runtime.client
          .request("session.question.respond", {
            sessionId: this.sessionId,
            branchId: this.branchId,
            requestId: question.requestId,
            callId: question.callId,
            declined: true,
          })
          .catch(() => {}),
      );
    }
    if (tasks.length > 0) {
      await Promise.allSettled(tasks);
    }
  }

  async abort(): Promise<void> {
    if (this.disposed) {
      return;
    }
    const turn = this.activeTurn;
    await this.clearPendingInteractions();
    if (this.runtime.client.isConnected) {
      await this.runtime.client
        .request("session.stop", {
          sessionId: this.sessionId,
          branchId: this.branchId,
          reason: "aborted",
        })
        .catch(() => {});
    }
    if (turn && !turn.settled) {
      this.finishTurn(turn, "aborted");
    }
  }

  async setModel(model: ModelRef): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.currentModel = model;
    await this.runtime.client.request("session.model.update", {
      sessionId: this.sessionId,
      branchId: this.branchId,
      ...(model.provider ? { providerId: model.provider } : {}),
      modelId: model.id,
    });
  }

  async setThinkingLevel(_level: ThinkingLevel): Promise<void> {
    // Dim model-config mode controls reasoning effort in model config; no-op here.
  }

  async setPermissionMode(mode: PermissionMode): Promise<void> {
    this.permissionMode = mode;
    if (this.disposed) {
      return;
    }
    const current = (await this.runtime.client.request("session.permission.get", {
      sessionId: this.sessionId,
      branchId: this.branchId,
    })) as {
      version: number;
      policy: Record<string, unknown>;
    };
    await this.runtime.client.request("session.permission.update", {
      sessionId: this.sessionId,
      branchId: this.branchId,
      expectedVersion: current.version,
      policy: {
        ...current.policy,
        preset: mapDimPermissionPreset(mode),
      },
    });
  }

  async rewindToTurn(keepTurns: number): Promise<RuntimeRewindResult> {
    if (this.disposed) {
      throw new Error(`Dim session "${this.sessionId}" is disposed`);
    }
    if (keepTurns < 0) {
      throw new Error(`Invalid keepTurns value: ${keepTurns}`);
    }

    let targetSeq: number | undefined;
    if (keepTurns === 0) {
      targetSeq = this.initialSequence;
    } else if (keepTurns <= this.turnEndSequences.length) {
      targetSeq = this.turnEndSequences[keepTurns - 1];
    } else {
      // Refresh from history in case turns occurred before attach
      const historyTurns = await this.runtime.readTurnEndSequences(
        this.sessionId,
        this.branchId,
      );
      this.turnEndSequences.length = 0;
      this.turnEndSequences.push(...historyTurns);
      targetSeq = this.turnEndSequences[keepTurns - 1];
    }

    if (targetSeq === undefined) {
      throw new Error(
        `Unable to determine fork rest point for keepTurns=${keepTurns}`,
      );
    }

    const forked = (await this.runtime.client.request("session.fork", {
      sessionId: this.sessionId,
      at: targetSeq,
    })) as { sessionId: string; sequence: number };

    const oldId = this.sessionId;
    await this.runtime.client
      .request("session.detach", { sessionId: oldId })
      .catch(() => {});

    this.sessionId = forked.sessionId;
    this.ref = {
      runtimeId: this.runtime.id,
      sessionId: forked.sessionId,
      cwd: this.cwd,
    };
    this.turnEndSequences.length = keepTurns;
    if (keepTurns === 0) {
      this.initialSequence = forked.sequence;
    }

    const attached = (await this.runtime.client.request("session.attach", {
      sessionId: forked.sessionId,
    })) as { defaultBranch?: { branchId?: string } };
    if (attached?.defaultBranch?.branchId) {
      this.branchId = attached.defaultBranch.branchId;
    }

    return { forkedRef: this.ref };
  }

  async compact(_instructions?: string): Promise<SessionCompactionResult> {
    if (this.disposed) {
      throw new Error(`Dim session "${this.sessionId}" is disposed`);
    }
    let raw: Record<string, unknown> | null | undefined;
    try {
      raw = (await this.runtime.client.request(
        "session.context.compact",
        {
          sessionId: this.sessionId,
          branchId: this.branchId,
        },
        120_000,
      )) as Record<string, unknown> | null | undefined;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("Method not found") || msg.includes("-32601")) {
        throw new Error("Compaction is not supported by this runtime session");
      }
      throw err;
    }

    const status = typeof raw?.status === "string" ? raw.status : undefined;
    if (status === "skipped" || raw?.skipped === true) {
      throw new Error("Nothing to compact (session too small)");
    }
    if (
      status === "failed" ||
      (typeof raw?.failureReason === "string" && raw.failureReason.trim())
    ) {
      throw new Error(
        typeof raw?.failureReason === "string" && raw.failureReason.trim()
          ? raw.failureReason.trim()
          : "Context compaction failed",
      );
    }

    const tokensBefore =
      typeof raw?.usedTokensBefore === "number"
        ? raw.usedTokensBefore
        : typeof raw?.tokensBefore === "number"
          ? raw.tokensBefore
          : undefined;
    const tokensAfter =
      typeof raw?.usedTokensAfter === "number"
        ? raw.usedTokensAfter
        : typeof raw?.tokensAfter === "number"
          ? raw.tokensAfter
          : undefined;
    const summary =
      typeof raw?.summary === "string" && raw.summary.trim()
        ? raw.summary.trim()
        : undefined;

    return {
      ...(summary !== undefined ? { summary } : {}),
      ...(tokensBefore !== undefined ? { tokensBefore } : {}),
      ...(tokensAfter !== undefined ? { tokensAfter } : {}),
    };
  }

  async respond(req: ApprovalRequestId, decision: Decision): Promise<void> {
    if (this.disposed) {
      return;
    }
    const question = this.pendingQuestions.get(req);
    if (question) {
      this.pendingQuestions.delete(req);
      await this.runtime.client.request("session.question.respond", {
        sessionId: this.sessionId,
        branchId: this.branchId,
        requestId: question.requestId,
        callId: question.callId,
        ...(decision.kind === "deny"
          ? { declined: true }
          : { answers: [] }),
      });
      return;
    }

    const pendingAction = this.pendingApprovals.get(req);
    if (pendingAction !== undefined) {
      this.pendingApprovals.delete(req);
      if (decision.kind === "allow") {
        if (decision.scope === "session" || decision.scope === "always") {
          this.sessionAllowedTools.add(pendingAction);
        }
      }
    }

    await this.runtime.client.request("approval.respond", {
      sessionId: this.sessionId,
      branchId: this.branchId,
      requestId: req,
      decision: decision.kind === "allow" ? "allow" : "deny",
    });
  }

  failActiveTurn(reason: string): void {
    if (this.activeTurn && !this.activeTurn.settled) {
      this.finishTurn(this.activeTurn, "error", reason);
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    await this.clearPendingInteractions();
    if (this.activeTurn && !this.activeTurn.settled) {
      this.finishTurn(this.activeTurn, "interrupted");
    }
    this.runtime.unregisterSession(this);
    if (this.runtime.client.isConnected) {
      await this.runtime.client
        .request("session.detach", { sessionId: this.sessionId })
        .catch(() => {});
    }
  }
}

export class DimRuntime implements AgentRuntime {
  readonly id = "dim";
  readonly isBuiltin = false;
  readonly displayName = "Dim";
  readonly client = new DimAppServerClient();

  private customPath?: string;
  private readonly prefixArgs: readonly string[];
  private readonly homeDir: string;
  private readonly socketPath: string;
  private readonly minVersion: string;
  private readonly lockedVersion: string;
  private readonly platforms: Partial<
    Record<RuntimePlatformKey, RuntimePlatformAsset>
  >;
  private readonly platformKey: RuntimePlatformKey;
  private readonly runCommand: DimCommandRunner;

  private readonly registeredProviders = new Set<RegisteredProviderEntry>();
  private readonly sessions = new Set<DimRuntimeSession>();
  private activeBinding?: DimModelBinding;
  private pendingConfigRestart = false;
  private incompatibilityReason?: string;

  constructor(options: DimRuntimeOptions = {}) {
    this.customPath =
      typeof options.command === "string" && options.command.trim().length > 0
        ? options.command.trim()
        : undefined;
    this.prefixArgs = options.commandArgs ?? [];
    this.homeDir = options.homeDir ?? defaultMiraDimHome();
    this.socketPath =
      options.socketPath ??
      path.join(this.homeDir, "rust", "mira-app-server.sock");
    this.minVersion = options.minVersion ?? DEFAULT_MIN_DIM_VERSION;
    this.lockedVersion = options.lockedVersion ?? DIM_LOCKED_VERSION;
    this.platforms = options.platforms ?? DIM_MANAGED_PLATFORMS;
    this.platformKey =
      options.platformKey ??
      (`${process.platform}-${process.arch}` as RuntimePlatformKey);
    this.runCommand = options.runCommand ?? defaultRunCommand;

    this.client.onNotification((notice) => {
      for (const sess of this.sessions) {
        sess.handleNotification(notice);
      }
    });

    this.client.onReconnected(async () => {
      for (const sess of this.sessions) {
        await sess.reattach().catch(() => {});
      }
    });

    this.client.onDisconnectFailed((reason) => {
      for (const sess of this.sessions) {
        sess.failActiveTurn(reason);
      }
    });
  }

  private resolveManagedExecutable(): string {
    const asset = this.platforms[this.platformKey];
    const relExec =
      asset?.executable ??
      (process.platform === "win32" ? "bin/dimcode.exe" : "bin/dimcode");
    return path.join(this.homeDir, "bin", relExec);
  }

  private resolveActiveExecutable(): {
    readonly source: RuntimeSource;
    readonly command: string;
  } {
    if (this.customPath) {
      return { source: "external", command: this.customPath };
    }
    return { source: "managed", command: this.resolveManagedExecutable() };
  }

  capabilities(): RuntimeCapabilities {
    const features = this.client.features;
    if (features.size === 0) {
      return {
        ...DIM_CAPABILITIES,
        permissionModes: [...DIM_CAPABILITIES.permissionModes],
      };
    }
    return {
      ...DIM_CAPABILITIES,
      rewind: features.has("session.fork") ? "fork" : "none",
      mcp: features.has("session.mcp"),
      turnContext: features.has(DIM_TURN_CONTEXT_FEATURE),
      permissionModes: [...DIM_CAPABILITIES.permissionModes],
    };
  }

  installSpec(): RuntimeManagedInstallSpec {
    return {
      version: this.lockedVersion,
      platforms: this.platforms,
      homeDir: this.homeDir,
    };
  }

  storageArea(): StorageArea {
    return createDimStorageArea({ homeDir: this.homeDir });
  }

  private describeCache:
    | { key: string; at: number; value: RuntimeDescriptor }
    | undefined;

  async setCustomPath(nextPath: string | undefined): Promise<void> {
    const normalized =
      typeof nextPath === "string" && nextPath.trim().length > 0
        ? nextPath.trim()
        : undefined;
    if (normalized === this.customPath) {
      return;
    }
    await this.client.close();
    this.customPath = normalized;
    this.incompatibilityReason = undefined;
    this.describeCache = undefined;
  }

  async describe(): Promise<RuntimeDescriptor> {
    const { source, command } = this.resolveActiveExecutable();
    const cacheKey = `${source}:${command}:${this.incompatibilityReason ?? ""}`;
    const now = Date.now();
    if (
      this.describeCache &&
      this.describeCache.key === cacheKey &&
      now - this.describeCache.at < 15_000
    ) {
      return this.describeCache.value;
    }
    const result = await this.describeUncached(source, command);
    this.describeCache = { key: cacheKey, at: now, value: result };
    return result;
  }

  private async describeUncached(
    source: RuntimeSource,
    command: string,
  ): Promise<RuntimeDescriptor> {
    const requiredVersion =
      source === "managed" ? this.lockedVersion : this.minVersion;

    const probe = await this.runCommand(
      command,
      [...this.prefixArgs, "--version"],
      4000,
    );
    if (!probe.ok) {
      if (source === "managed" && probe.code === "ENOENT") {
        return {
          id: this.id,
          label: "Dim",
          description: "External coding engine",
          source,
          state: "not-installed",
          requiredVersion,
          unavailableReason: "Dim is not installed",
        };
      }
      return {
        id: this.id,
        label: "Dim",
        description: "External coding engine",
        source,
        state: "error",
        requiredVersion,
        unavailableReason:
          probe.code === "ENOENT"
            ? `Executable not found at "${command}"`
            : `Failed to execute "${command}"`,
      };
    }

    const combined = `${probe.stdout}\n${probe.stderr}`.trim();
    const parsed = parseDimVersion(combined);
    if (!parsed) {
      return {
        id: this.id,
        label: "Dim",
        description: "External coding engine",
        source,
        state: "error",
        requiredVersion,
        unavailableReason: `Unable to parse Dim version from "${combined}"`,
      };
    }

    if (!isDimVersionCompatible(parsed.raw, this.minVersion)) {
      return {
        id: this.id,
        label: "Dim",
        description: "External coding engine",
        source,
        state: "incompatible",
        version: parsed.raw,
        requiredVersion,
        unavailableReason: `Dim ${parsed.raw} is below minimum required version ${this.minVersion}`,
      };
    }

    if (this.incompatibilityReason) {
      return {
        id: this.id,
        label: "Dim",
        description: "External coding engine",
        source,
        state: "incompatible",
        version: parsed.raw,
        requiredVersion,
        unavailableReason: this.incompatibilityReason,
      };
    }

    if (source === "managed" && parsed.raw !== this.lockedVersion) {
      return {
        id: this.id,
        label: "Dim",
        description: "External coding engine",
        source,
        state: "outdated",
        version: parsed.raw,
        requiredVersion: this.lockedVersion,
        unavailableReason: `Dim ${parsed.raw} differs from managed version ${this.lockedVersion}`,
      };
    }

    return {
      id: this.id,
      label: "Dim",
      description: "External coding engine",
      source,
      state: "ready",
      version: parsed.raw,
      requiredVersion,
    };
  }

  supportedApis(): readonly string[] {
    return [...DIM_SUPPORTED_APIS];
  }

  registerModelProvider(
    provider: RuntimeModelProvider,
    sourceId?: string,
  ): Disposable {
    const entry: RegisteredProviderEntry = {
      provider,
      sourceId: sourceId ?? provider.id,
      disposed: false,
    };
    this.registeredProviders.add(entry);
    void this.handleProviderConfigChanged().catch(() => {});
    return {
      dispose: () => {
        if (!entry.disposed) {
          entry.disposed = true;
          this.registeredProviders.delete(entry);
          void this.handleProviderConfigChanged().catch(() => {});
        }
      },
    };
  }

  getModelCost(
    model?: ModelRef,
  ): ModelInfo["cost"] | undefined {
    if (!model) {
      return undefined;
    }
    for (const provider of this.getActiveProviders()) {
      if (model.provider && provider.id !== model.provider) {
        continue;
      }
      const match = (provider.models ?? []).find((m) => m.id === model.id);
      if (match?.cost) {
        return match.cost;
      }
    }
    return undefined;
  }

  private getActiveProviders(): readonly RuntimeModelProvider[] {
    return [...this.registeredProviders]
      .filter((e) => !e.disposed)
      .map((e) => e.provider);
  }

  private hasAnyActiveTurn(): boolean {
    for (const sess of this.sessions) {
      if (sess.isTurnActive) {
        return true;
      }
    }
    return false;
  }

  private async handleProviderConfigChanged(): Promise<void> {
    if (!this.client.isConnected) {
      return;
    }
    if (this.hasAnyActiveTurn()) {
      this.pendingConfigRestart = true;
      return;
    }
    const nextBinding = await buildDimModelBinding(
      this.homeDir,
      this.getActiveProviders(),
    );
    if (
      this.activeBinding &&
      nextBinding.fingerprint === this.activeBinding.fingerprint
    ) {
      return;
    }
    this.activeBinding = nextBinding;
    await this.restart();
  }

  onSessionTurnSettled(): void {
    if (this.pendingConfigRestart && !this.hasAnyActiveTurn()) {
      this.pendingConfigRestart = false;
      void this.handleProviderConfigChanged().catch(() => {});
    }
  }

  unregisterSession(session: DimRuntimeSession): void {
    this.sessions.delete(session);
  }

  async ensureConnected(preferredModel?: ModelRef): Promise<void> {
    if (this.client.isConnected) {
      return;
    }
    const { command } = this.resolveActiveExecutable();
    const binding = await buildDimModelBinding(
      this.homeDir,
      this.getActiveProviders(),
      preferredModel,
    );
    this.activeBinding = binding;

    try {
      await this.client.connect({
        command,
        prefixArgs: this.prefixArgs,
        homeDir: this.homeDir,
        socketPath: this.socketPath,
        modelConfigPath: binding.configPath,
        env: binding.env,
      });
      this.incompatibilityReason = undefined;
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/missing required features|below minimum supported/i.test(msg)) {
        this.incompatibilityReason = msg;
      }
      throw err;
    }
  }

  async readTurnEndSequences(
    sessionId: string,
    branchId: string,
  ): Promise<number[]> {
    const sequences: number[] = [];
    let after: number | undefined;
    while (true) {
      const page = (await this.client.request("session.history", {
        sessionId,
        branchId,
        ...(after !== undefined ? { after } : {}),
        limit: 200,
      })) as {
        events?: Array<Record<string, unknown>>;
        nextAfter?: number;
        done?: boolean;
      };
      for (const ev of page.events ?? []) {
        if (
          ev.type === "turn" &&
          ev.name === "end" &&
          typeof ev.sequence === "number"
        ) {
          sequences.push(ev.sequence);
        }
      }
      if (page.done || typeof page.nextAfter !== "number" || page.nextAfter === after) {
        break;
      }
      after = page.nextAfter;
    }
    return sequences;
  }

  private async syncMcpServers(
    mcpServers?: readonly RuntimeMcpServerSpec[],
  ): Promise<void> {
    if (
      !mcpServers ||
      mcpServers.length === 0 ||
      !this.client.features.has("mcp.save") ||
      !this.client.features.has("mcp.catalog")
    ) {
      return;
    }

    for (const srv of mcpServers) {
      let configuration: Record<string, unknown> | undefined;
      if (srv.transport === "http" && srv.url) {
        configuration = {
          type: "http",
          url: srv.url,
          ...(srv.headers && Object.keys(srv.headers).length > 0
            ? { headers: srv.headers }
            : {}),
        };
      } else if (srv.command) {
        configuration = {
          command: srv.command,
          ...(srv.args && srv.args.length > 0 ? { args: [...srv.args] } : {}),
          ...(srv.env && Object.keys(srv.env).length > 0
            ? { env: srv.env }
            : {}),
          ...(srv.cwd ? { cwd: srv.cwd } : {}),
        };
      }
      if (!configuration) {
        continue;
      }
      try {
        const catalog = (await this.client.request("mcp.catalog", {})) as {
          userRevision?: string;
        };
        if (typeof catalog?.userRevision !== "string") {
          continue;
        }
        await this.client.request("mcp.save", {
          id: srv.name,
          source: "user",
          expectedVersion: catalog.userRevision,
          configuration,
        });
      } catch {
        // Best-effort MCP registration; fail open so session still starts
      }
    }
  }

  async createSession(opts: SessionOptions): Promise<RuntimeSession> {
    await this.ensureConnected(opts.model);
    await this.syncMcpServers(opts.mcpServers);

    const permissionMode = opts.permissionMode ?? "default";
    const appendSystemPrompt = buildAppendSystemPrompt(
      opts.systemPrompt,
      opts.contextFiles,
    );

    const createParams: Record<string, unknown> = {
      cwd: opts.cwd,
      ...(opts.model
        ? {
            model: {
              ...(opts.model.provider ? { provider: opts.model.provider } : {}),
              modelId: opts.model.id,
            },
          }
        : {}),
      ...(appendSystemPrompt ? { appendSystemPrompt } : {}),
      permissionPolicy: {
        preset: mapDimPermissionPreset(permissionMode),
        allowedTools: [],
        disallowedTools: [],
      },
    };

    const created = (await this.client.request(
      "session.create",
      createParams,
    )) as { sessionId: string; sequence: number };

    const attached = (await this.client.request("session.attach", {
      sessionId: created.sessionId,
    })) as { defaultBranch?: { branchId?: string } };

    const session = new DimRuntimeSession(this, {
      sessionId: created.sessionId,
      branchId: attached?.defaultBranch?.branchId ?? "main",
      cwd: opts.cwd,
      ...(opts.allowedWriteRoots
        ? { allowedWriteRoots: opts.allowedWriteRoots }
        : {}),
      ...(opts.metadata?.untrustedOrigin === true
        ? { untrustedOrigin: true }
        : {}),
      ...(opts.tools ? { tools: opts.tools } : {}),
      ...(opts.evaluateToolPermission
        ? { evaluateToolPermission: opts.evaluateToolPermission }
        : {}),
      model: opts.model,
      permissionMode,
      initialSequence: created.sequence,
    });
    this.sessions.add(session);
    return session;
  }

  async resumeSession(
    ref: SessionRef,
    opts?: Partial<SessionOptions>,
  ): Promise<RuntimeSession> {
    await this.ensureConnected(opts?.model);
    await this.syncMcpServers(opts?.mcpServers);

    const attached = (await this.client.request("session.attach", {
      sessionId: ref.sessionId,
    })) as {
      sessionId?: string;
      cwd?: string;
      sequence?: number;
      defaultBranch?: { branchId?: string; sequence?: number };
    };

    const requestedCwd = opts?.cwd ?? ref.cwd;
    if (
      requestedCwd &&
      typeof attached?.cwd === "string" &&
      attached.cwd.trim().length > 0
    ) {
      const sameCwd = (() => {
        const ra = path.resolve(attached.cwd!);
        const rb = path.resolve(requestedCwd);
        if (ra === rb) return true;
        try {
          return fs.realpathSync(ra) === fs.realpathSync(rb);
        } catch {
          return false;
        }
      })();
      if (!sameCwd) {
        // Dim's `session.attach` cannot move a backend session to a different cwd;
        // detach and fail so Core falls back to a fresh session in the target cwd
        // rather than silently executing tools in the old directory.
        await this.client
          .request("session.detach", { sessionId: ref.sessionId })
          .catch(() => {});
        throw new Error(
          `Dim session "${ref.sessionId}" is bound to cwd "${attached.cwd}" and cannot resume in "${requestedCwd}"`,
        );
      }
    }

    const branchId = attached?.defaultBranch?.branchId ?? "main";

    const session = new DimRuntimeSession(this, {
      sessionId: ref.sessionId,
      branchId,
      cwd: requestedCwd ?? attached?.cwd ?? process.cwd(),
      ...(opts?.allowedWriteRoots
        ? { allowedWriteRoots: opts.allowedWriteRoots }
        : {}),
      ...(opts?.metadata?.untrustedOrigin === true
        ? { untrustedOrigin: true }
        : {}),
      ...(opts?.tools ? { tools: opts.tools } : {}),
      ...(opts?.evaluateToolPermission
        ? { evaluateToolPermission: opts.evaluateToolPermission }
        : {}),
      model: opts?.model,
      permissionMode: opts?.permissionMode ?? "default",
      initialSequence: attached?.sequence ?? 0,
      turnEndSequences: [],
    });
    this.sessions.add(session);
    if (opts?.model) {
      try {
        await session.setModel(opts.model);
      } catch (err) {
        this.sessions.delete(session);
        await this.client
          .request("session.detach", { sessionId: ref.sessionId })
          .catch(() => {});
        throw err;
      }
    }
    return session;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    const out: ModelInfo[] = [];
    const seen = new Set<string>();
    for (const provider of this.getActiveProviders()) {
      let models: readonly ModelInfo[] = provider.models ?? [];
      if (models.length === 0 && provider.listModels) {
        try {
          models = await provider.listModels();
        } catch {
          models = [];
        }
      }
      for (const m of models) {
        const key = `${provider.id}/${m.id}`;
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        out.push({ ...m, provider: m.provider ?? provider.id });
      }
    }
    return out;
  }

  async restart(): Promise<void> {
    await this.client.close();
    if (this.sessions.size > 0) {
      await this.ensureConnected();
      for (const sess of this.sessions) {
        await sess.reattach().catch(() => {});
      }
    }
  }

  async dispose(): Promise<void> {
    for (const sess of [...this.sessions]) {
      await sess.dispose().catch(() => {});
    }
    await this.client.close();
    this.activeBinding?.cleanup();
    this.activeBinding = undefined;
  }
}

export function createDimRuntime(options: DimRuntimeOptions = {}): DimRuntime {
  return new DimRuntime(options);
}
