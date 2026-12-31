import { readFile, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve as resolvePath } from "node:path";
import type { AgentRuntime } from "@mira/runtime-api";
import type {
  CommandMetadata,
  JsonSchema,
  StorageCompressionStatus,
} from "@mira/ui-api";
import { formatTokenCount, formatUsageUsd } from "@mira/ui-api";
import { WebSocket } from "ws";
import {
  defaultRunFilePath,
  readCoreRunFile,
  type CoreRunInfo,
} from "./run-file.ts";

export interface CliIo {
  readonly stdout: (line: string) => void;
  readonly stderr: (line: string) => void;
  readonly readStdin?: () => Promise<string>;
}

/** Subset of Core's command-source approval view the CLI prints and checks. */
interface CommandApprovalCliView {
  readonly approvalRequestId: string;
  readonly status: "pending" | "approved" | "expired";
  readonly cwd: string;
  readonly realPath: string;
  readonly config: {
    readonly args: readonly string[];
    readonly sha256: string;
    readonly timeoutSec: number;
    readonly allowNetwork: boolean;
  };
}

export interface CliRunOptions {
  readonly runFilePath?: string;
  readonly runtime?: AgentRuntime;
  readonly io?: CliIo;
  /** When true (or `MIRA_NO_HEADLESS_FALLBACK=1`), fail instead of silently falling back to an in-process headless Core. */
  readonly noHeadlessFallback?: boolean;
  /** When true (or `MIRA_ALLOW_HEADLESS_SESSION_FALLBACK=1`), allow `mira session ...` commands to fall back to an in-process headless Core when no daemon is running. */
  readonly allowHeadlessSessionFallback?: boolean;
  /** Override interactive TTY detection for tests (defaults to `Boolean(process.stdin.isTTY && process.stdout.isTTY)`). */
  readonly interactive?: boolean;
  /** Optional factory for starting an in-process Core when no daemon is running. */
  readonly startHeadlessCore: (runtime?: AgentRuntime) => Promise<{
    dispatch(method: string, params?: unknown): Promise<unknown>;
    dispose(): Promise<void>;
  }>;
}

interface CoreInvoker {
  call(method: string, params?: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

async function defaultReadStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const defaultIo: CliIo = {
  stdout: (line) => console.log(line),
  stderr: (line) => console.error(line),
  readStdin: defaultReadStdin,
};

interface CachedCommandsSnapshot {
  readonly pid: number;
  readonly startedAt: string;
  readonly commands: readonly CommandMetadata[];
}

function commandsCachePathFor(runFilePath: string): string {
  return join(dirname(runFilePath), "commands-cache.json");
}

function slimCommandsForCliCache(
  commands: readonly CommandMetadata[],
): readonly CommandMetadata[] {
  return commands.map((c) => ({
    id: c.id,
    domain: c.domain,
    action: c.action,
    ...(c.aliases ? { aliases: c.aliases } : {}),
    description: c.description,
    ...(c.kind ? { kind: c.kind } : {}),
    ...(c.positionalArgs ? { positionalArgs: c.positionalArgs } : {}),
    ...(c.cwdFromShell ? { cwdFromShell: c.cwdFromShell } : {}),
    inputSchema: {
      ...(c.inputSchema.type ? { type: c.inputSchema.type } : {}),
      ...(c.inputSchema.properties ? { properties: c.inputSchema.properties } : {}),
      ...(c.inputSchema.required ? { required: c.inputSchema.required } : {}),
      ...(c.inputSchema.additionalProperties !== undefined
        ? { additionalProperties: c.inputSchema.additionalProperties }
        : {}),
    },
  }));
}

async function readCachedCommands(
  runFilePath: string,
  info: CoreRunInfo | null,
): Promise<readonly CommandMetadata[] | null> {
  if (!info) return null;
  try {
    const raw = await readFile(commandsCachePathFor(runFilePath), "utf8");
    const parsed = JSON.parse(raw) as Partial<CachedCommandsSnapshot>;
    if (
      parsed.pid === info.pid &&
      parsed.startedAt === info.startedAt &&
      Array.isArray(parsed.commands) &&
      parsed.commands.length > 0
    ) {
      return parsed.commands as readonly CommandMetadata[];
    }
  } catch {
    // Cache miss or corrupt file
  }
  return null;
}

async function writeCachedCommands(
  runFilePath: string,
  info: CoreRunInfo | null,
  commands: readonly CommandMetadata[],
): Promise<void> {
  if (!info) return;
  try {
    const payload: CachedCommandsSnapshot = {
      pid: info.pid,
      startedAt: info.startedAt,
      commands: slimCommandsForCliCache(commands),
    };
    await writeFile(
      commandsCachePathFor(runFilePath),
      JSON.stringify(payload),
      { encoding: "utf8", mode: 0o600 },
    );
  } catch {
    // Non-fatal cache write failure
  }
}

async function tryConnectRunningCore(
  runFilePath: string,
  preloadedInfo?: CoreRunInfo | null,
): Promise<CoreInvoker | null> {
  const info =
    preloadedInfo !== undefined
      ? preloadedInfo
      : await readCoreRunFile(runFilePath);
  if (!info) {
    return null;
  }

  return await new Promise<CoreInvoker | null>((resolve) => {
    const ws = new WebSocket(info.wsUrl, {
      headers: {
        Authorization: `Bearer ${info.token}`,
        "X-Mira-Subscribe-Events": "0",
        "X-Mira-Client": "cli",
      },
      handshakeTimeout: 5000,
    });

    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        ws.terminate();
        resolve(null);
      }
    }, 5000);

    ws.once("open", () => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);

      let nextId = 1;
      const pending = new Map<
        number,
        { resolve: (v: unknown) => void; reject: (e: Error) => void }
      >();

      ws.on("message", (raw) => {
        try {
          const msg = JSON.parse(String(raw)) as Record<string, unknown>;
          if (typeof msg.id === "number") {
            const req = pending.get(msg.id);
            if (!req) {
              return;
            }
            pending.delete(msg.id);
            if (msg.error && typeof msg.error === "object") {
              const errObj = msg.error as {
                message?: string;
                code?: number | string;
                data?: unknown;
              };
              const err = new Error(errObj.message ?? "RPC error") as Error & {
                code?: number | string;
                data?: unknown;
              };
              if (errObj.code !== undefined) err.code = errObj.code;
              if (errObj.data !== undefined) err.data = errObj.data;
              req.reject(err);
            } else {
              req.resolve(msg.result);
            }
          }
        } catch {
          // Ignore malformed frames
        }
      });

      ws.on("close", () => {
        for (const [id, req] of pending) {
          req.reject(new Error("Connection closed before response arrived"));
          pending.delete(id);
        }
      });

      const defaultRpcTimeoutMs = (() => {
        const raw = Number(process.env.MIRA_CLI_RPC_TIMEOUT_MS);
        return Number.isFinite(raw) && raw > 0 ? raw : 60_000;
      })();
      const longRpcTimeoutMs = Math.max(defaultRpcTimeoutMs, 630_000);
      const isLongRunningMethod = (method: string): boolean =>
        method === "session.prompt" ||
        method === "session.continue" ||
        method === "agents.wait" ||
        method === "automation.run" ||
        method === "mcp.login" ||
        method === "model.provider.login" ||
        method === "model.provider.refresh" ||
        method === "model.health.probe" ||
        method === "github.app.connect" ||
        method === "daemon.restart" ||
        method === "daemon.upgrade" ||
        method === "daemon.rollback" ||
        method === "update.install" ||
        method === "plugin.add" ||
        method === "plugin.update" ||
        method === "browser.engine.install" ||
        method === "browser.watch" ||
        method === "storage.preview" ||
        method === "autopilot.start" ||
        method === "autopilot.switch-driver" ||
        method === "autopilot.advance" ||
        method === "autopilot.set-target" ||
        method === "autopilot.set-batch-size" ||
        method === "autopilot.clear-scope" ||
        method === "autopilot.stop" ||
        method === "autopilot.resume" ||
        method === "autopilot.next" ||
        method === "autopilot.prompt" ||
        method === "autopilot.adopt" ||
        method === "autopilot.takeover" ||
        method === "github.merge-gate" ||
        method === "github.merge-gate.request" ||
        method === "team.rigor.lower" ||
        method === "team.rigor.lower.request";
      resolve({
        call(method, params) {
          const id = nextId++;
          const timeoutMs =
            method === "runtime.install"
              ? // Runtime packages can be hundreds of MB.
                Math.max(defaultRpcTimeoutMs, 1_800_000)
              : method === "daemon.upgrade" || method === "update.install"
                ? // Waits up to 30 minutes for running commands, plus download and self-check.
                  Math.max(defaultRpcTimeoutMs, 2_700_000)
              : isLongRunningMethod(method)
                ? longRpcTimeoutMs
                : defaultRpcTimeoutMs;
          return new Promise((res, rej) => {
            const callTimer = setTimeout(() => {
              if (pending.delete(id)) {
                rej(new Error(`RPC call "${method}" timed out after ${timeoutMs}ms`));
              }
            }, timeoutMs);
            pending.set(id, {
              resolve: (v) => {
                clearTimeout(callTimer);
                res(v);
              },
              reject: (e) => {
                clearTimeout(callTimer);
                rej(e);
              },
            });
            ws.send(
              JSON.stringify({
                jsonrpc: "2.0",
                id,
                method,
                ...(params !== undefined ? { params } : {}),
              }),
            );
          });
        },
        async close() {
          if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
            ws.close();
          }
        },
      });
    });

    ws.once("error", () => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        resolve(null);
      }
    });
  });
}

function coerceValue(raw: string, schema?: JsonSchema): unknown {
  const type = schema?.type;
  if (type === "boolean") {
    const lower = raw.trim().toLowerCase();
    if (lower === "true" || lower === "1" || lower === "on") return true;
    if (lower === "false" || lower === "0" || lower === "off") return false;
    throw new Error(`Invalid boolean value "${raw}"`);
  }
  if (type === "number" || type === "integer") {
    const num = Number(raw);
    if (!Number.isFinite(num)) {
      throw new Error(`Invalid numeric value "${raw}"`);
    }
    if (type === "integer" && !Number.isInteger(num)) {
      throw new Error(`Expected integer value, got "${raw}"`);
    }
    return num;
  }
  if (type === "array") {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed;
    } catch {
      // Fall through to comma-separated coercion when `schema.items` is declared.
    }
    if (schema?.items) {
      return raw
        .split(",")
        .map((part) => part.trim())
        .filter((part) => part.length > 0)
        .map((part) => {
          const normalized =
            (schema.items?.type === "integer" || schema.items?.type === "number") &&
            part.startsWith("#")
              ? part.slice(1)
              : part;
          return coerceValue(normalized, schema.items);
        });
    }
    throw new Error(`Expected JSON array value, got "${raw}"`);
  }
  if (type === "object") {
    try {
      return JSON.parse(raw);
    } catch {
      throw new Error(`Expected JSON object value, got "${raw}"`);
    }
  }
  return raw;
}

function setNestedProperty(
  target: Record<string, unknown>,
  path: readonly string[],
  value: unknown,
): void {
  let cursor = target;
  for (let i = 0; i < path.length - 1; i++) {
    const seg = path[i]!;
    const existing = cursor[seg];
    if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  cursor[path[path.length - 1]!] = value;
}

function kebabToCamel(key: string): string {
  return key.replace(/-([a-z0-9])/g, (_, ch: string) => ch.toUpperCase());
}

interface ResolvedFlag {
  readonly path: readonly string[];
  readonly schema?: JsonSchema;
  readonly valid: boolean;
}

function resolveAndValidateFlagPath(root: JsonSchema, rawKey: string): ResolvedFlag {
  const segments = rawKey.split(".");
  if (segments.length === 0 || segments.some((s) => s.length === 0)) {
    return { path: segments, valid: false };
  }

  // Allow passthrough only if the command schema omits `properties` entirely and
  // does not forbid additionalProperties.
  if (root.properties === undefined && root.additionalProperties !== false) {
    return {
      path: segments.map(kebabToCamel),
      schema:
        typeof root.additionalProperties === "object" && segments.length === 1
          ? root.additionalProperties
          : undefined,
      valid: true,
    };
  }

  const resolvedPath: string[] = [];
  let current: JsonSchema | undefined = root;

  for (let i = 0; i < segments.length; i++) {
    const rawSeg = segments[i]!;
    if (!current) {
      return { path: resolvedPath, valid: false };
    }

    const props: Readonly<Record<string, JsonSchema>> | undefined = current.properties;
    if (props) {
      if (Object.prototype.hasOwnProperty.call(props, rawSeg)) {
        resolvedPath.push(rawSeg);
        current = props[rawSeg];
        continue;
      }
      const camelSeg = kebabToCamel(rawSeg);
      if (Object.prototype.hasOwnProperty.call(props, camelSeg)) {
        resolvedPath.push(camelSeg);
        current = props[camelSeg];
        continue;
      }
    }

    if (current.additionalProperties === true) {
      for (let j = i; j < segments.length; j++) {
        resolvedPath.push(kebabToCamel(segments[j]!));
      }
      return { path: resolvedPath, schema: undefined, valid: true };
    }
    if (typeof current.additionalProperties === "object") {
      resolvedPath.push(kebabToCamel(rawSeg));
      current = current.additionalProperties;
      continue;
    }

    // Nested dotted flag under a declared open-object or untyped union parameter
    // (e.g. --scope.cwd, --sourceConfig.timeoutSec, --goal.title).
    if (
      i > 0 &&
      (current.type === "object" || current.type === undefined) &&
      current.properties === undefined &&
      current.additionalProperties !== false
    ) {
      for (let j = i; j < segments.length; j++) {
        resolvedPath.push(kebabToCamel(segments[j]!));
      }
      return { path: resolvedPath, schema: undefined, valid: true };
    }

    return { path: resolvedPath, valid: false };
  }

  return { path: resolvedPath, schema: current, valid: true };
}

function isShortOptionToken(token: string): boolean {
  if (!token.startsWith("-") || token === "-" || token.startsWith("--")) {
    return false;
  }
  // Keep negative numeric literals (e.g. -1, -3.14) as positional values.
  if (/^-(?:\d+(?:\.\d+)?|\.\d+)$/.test(token)) {
    return false;
  }
  return true;
}

function formatValidOptions(cmd: CommandMetadata): string {
  const opts = Object.keys(cmd.inputSchema.properties ?? {}).map((k) => `--${k}`);
  opts.push("--json", "--help");
  return opts.join(", ");
}

function formatUnknownOptionError(cmd: CommandMetadata, optionToken: string): Error {
  const cmdLabel = `mira ${cmd.domain} ${formatActionDisplay(cmd.action)}`;
  return new Error(
    `Unknown option "${optionToken}" for "${cmdLabel}".\nValid options: ${formatValidOptions(cmd)}`,
  );
}

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//;

/**
 * Resolves a local filesystem path against the CLI caller's working directory
 * (and expands `~` / `~/...`) before sending parameters to a potentially
 * root-cwd daemon Core. Empty strings and URI strings are preserved as-is.
 */
export function resolveCliLocalPath(
  raw: string,
  baseCwd: string = process.cwd(),
): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || URI_SCHEME_RE.test(trimmed)) {
    return raw;
  }
  if (trimmed === "~") {
    return homedir();
  }
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return resolvePath(homedir(), trimmed.slice(2));
  }
  return resolvePath(baseCwd, trimmed);
}

function looksLikeExplicitRelativeOrHomePath(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed === "." ||
    trimmed === ".." ||
    trimmed === "~" ||
    trimmed.startsWith("./") ||
    trimmed.startsWith("../") ||
    trimmed.startsWith("~/") ||
    trimmed.startsWith(".\\") ||
    trimmed.startsWith("..\\") ||
    trimmed.startsWith("~\\")
  );
}

function resolveCliPathValueBySchema(
  schema: JsonSchema | undefined,
  value: unknown,
  baseCwd: string,
): unknown {
  if (!schema || value === null || value === undefined) {
    return value;
  }
  if (typeof value === "string") {
    if (schema.format === "local-path") {
      return resolveCliLocalPath(value, baseCwd);
    }
    if (
      schema.format === "local-path-or-id" &&
      looksLikeExplicitRelativeOrHomePath(value)
    ) {
      return resolveCliLocalPath(value, baseCwd);
    }
    return value;
  }
  if (Array.isArray(value)) {
    if (schema.items) {
      for (let i = 0; i < value.length; i++) {
        value[i] = resolveCliPathValueBySchema(schema.items, value[i], baseCwd);
      }
    }
    return value;
  }
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>;
    const props = schema.properties;
    const additional =
      typeof schema.additionalProperties === "object"
        ? schema.additionalProperties
        : undefined;
    for (const key of Object.keys(obj)) {
      const propSchema = props?.[key] ?? additional;
      if (propSchema) {
        obj[key] = resolveCliPathValueBySchema(propSchema, obj[key], baseCwd);
      }
    }
    return obj;
  }
  return value;
}

function resolveCliPathParams(
  cmd: CommandMetadata,
  params: Record<string, unknown>,
  baseCwd: string,
): void {
  resolveCliPathValueBySchema(cmd.inputSchema, params, baseCwd);
}

export interface ParsedCommandArgs {
  readonly params: Record<string, unknown>;
  readonly json: boolean;
  readonly help: boolean;
  readonly keyStdin: boolean;
  readonly valueStdin: boolean;
}

export interface ParseCommandArgsOptions {
  /** Base working directory used to resolve local path parameters (defaults to `process.cwd()`). */
  readonly cwd?: string;
}

export function parseCommandArgs(
  cmd: CommandMetadata,
  rawArgs: readonly string[],
  options: ParseCommandArgsOptions = {},
): ParsedCommandArgs {
  const doubleDashIdx = rawArgs.indexOf("--");
  const optionScanSlice =
    doubleDashIdx === -1 ? rawArgs : rawArgs.slice(0, doubleDashIdx);
  if (optionScanSlice.includes("--help") || optionScanSlice.includes("-h")) {
    return {
      params: {},
      json: optionScanSlice.includes("--json"),
      help: true,
      keyStdin: false,
      valueStdin: false,
    };
  }

  const params: Record<string, unknown> = {};
  const positionals: string[] = [];
  let json = false;
  let help = false;
  let keyStdin = false;
  let valueStdin = false;
  let afterDoubleDash = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const token = rawArgs[i]!;
    if (afterDoubleDash) {
      positionals.push(token);
      continue;
    }
    if (token === "--") {
      afterDoubleDash = true;
      continue;
    }
    if (token === "--json") {
      json = true;
      continue;
    }
    if (token === "--help" || token === "-h") {
      help = true;
      continue;
    }
    if (token === "--key-stdin") {
      keyStdin = true;
      continue;
    }
    if (token === "--value-stdin") {
      valueStdin = true;
      continue;
    }
    if (token.startsWith("--no-")) {
      const key = token.slice(5);
      const resolved = resolveAndValidateFlagPath(cmd.inputSchema, key);
      if (!resolved.valid) {
        throw formatUnknownOptionError(cmd, token);
      }
      if (resolved.schema?.type !== undefined && resolved.schema.type !== "boolean") {
        throw new Error(
          `Option "--${key}" is not a boolean flag and cannot be negated with "${token}"`,
        );
      }
      setNestedProperty(params, resolved.path, false);
      continue;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      let key: string;
      let rawVal: string | undefined;
      if (eqIdx !== -1) {
        key = token.slice(2, eqIdx);
        rawVal = token.slice(eqIdx + 1);
      } else {
        key = token.slice(2);
      }
      const resolved = resolveAndValidateFlagPath(cmd.inputSchema, key);
      if (!resolved.valid) {
        throw formatUnknownOptionError(cmd, `--${key}`);
      }
      const { path, schema } = resolved;

      if (rawVal === undefined) {
        const isImplicitBooleanFlag =
          cmd.id === "team.import" && key === "overwrite";
        if (schema?.type === "boolean" || isImplicitBooleanFlag) {
          const next = rawArgs[i + 1];
          if (
            next === "true" ||
            next === "false" ||
            next === "on" ||
            next === "off"
          ) {
            rawVal = next;
            i++;
          } else {
            setNestedProperty(params, path, true);
            continue;
          }
        } else {
          const next = rawArgs[i + 1];
          if (next === undefined) {
            throw new Error(`Missing value for flag "--${key}"`);
          }
          rawVal = next;
          i++;
        }
      }
      setNestedProperty(params, path, coerceValue(rawVal, schema));
      continue;
    }
    if (isShortOptionToken(token)) {
      throw formatUnknownOptionError(cmd, token);
    }
    positionals.push(token);
  }

  const posNames = cmd.positionalArgs ?? [];
  for (let i = 0; i < positionals.length; i++) {
    const name = posNames[i];
    if (!name) {
      throw new Error(`Unexpected positional argument "${positionals[i]}"`);
    }
    const schema = cmd.inputSchema.properties?.[name];
    if (schema?.type === "array" && i === posNames.length - 1) {
      if (!(name in params)) {
        const rest = positionals.slice(i);
        const itemSchema = schema.items;
        const collected: unknown[] = [];
        for (const tok of rest) {
          if (tok.trim().startsWith("[")) {
            const arr = coerceValue(tok, schema);
            if (Array.isArray(arr)) collected.push(...arr);
          } else {
            for (const part of tok.split(",").map((s) => s.trim()).filter(Boolean)) {
              const normalized =
                (itemSchema?.type === "integer" || itemSchema?.type === "number") &&
                part.startsWith("#")
                  ? part.slice(1)
                  : part;
              collected.push(coerceValue(normalized, itemSchema));
            }
          }
        }
        params[name] = collected;
      }
      break;
    }
    if (!(name in params)) {
      params[name] = coerceValue(positionals[i]!, schema);
    }
  }

  resolveCliPathParams(cmd, params, options.cwd ?? process.cwd());

  if (!help) {
    for (const reqKey of cmd.inputSchema.required ?? []) {
      if (params[reqKey] === undefined) {
        if (reqKey === "apiKey" && keyStdin) {
          continue;
        }
        if (reqKey === "value" && valueStdin) {
          continue;
        }
        throw new Error(`Missing required parameter "${reqKey}"`);
      }
    }
  }

  return { params, json, help, keyStdin, valueStdin };
}

function formatActionDisplay(action: string): string {
  return action.replace(/\./g, " ");
}

/** Pointer so external AI hosts discover they can co-pilot autopilot (`autopilot.guide`). */
export const AUTOPILOT_GUIDE_HINT =
  "AI hosts (Claude Code, Codex, ...) can act as autopilot co-pilot: run `mira autopilot guide`.";

export function formatTopLevelHelp(commands: readonly CommandMetadata[]): string {
  const byDomain = new Map<string, CommandMetadata[]>();
  for (const cmd of commands) {
    const list = byDomain.get(cmd.domain) ?? [];
    list.push(cmd);
    byDomain.set(cmd.domain, list);
  }

  const maxActionLen = Math.max(
    14,
    ...commands.map((c) => formatActionDisplay(c.action).length),
  );

  const lines: string[] = [
    "Usage:",
    "  mira serve [--config <path>] [--host <host>] [--port <port>] [--once]",
    "  mira <domain> <action> [args...] [--json] [--help]",
    "",
    "Commands (generated from Core command registry):",
  ];

  for (const [domain, list] of [...byDomain.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    lines.push(`  ${domain}`);
    for (const cmd of list) {
      const display = formatActionDisplay(cmd.action);
      lines.push(`    ${display.padEnd(maxActionLen + 2)} ${cmd.description}`);
    }
  }
  if (byDomain.has("autopilot")) lines.push("", AUTOPILOT_GUIDE_HINT);

  return lines.join("\n");
}

export function formatDomainHelp(
  domain: string,
  commands: readonly CommandMetadata[],
): string {
  const domainCmds = commands.filter((c) => c.domain === domain);
  const maxActionLen = Math.max(
    16,
    ...domainCmds.map((c) => formatActionDisplay(c.action).length),
  );
  const lines: string[] = [
    `Usage: mira ${domain} <action> [args...] [--json] [--help]`,
    "",
    "Actions:",
  ];
  for (const cmd of domainCmds) {
    const display = formatActionDisplay(cmd.action);
    lines.push(`  ${display.padEnd(maxActionLen + 2)} ${cmd.description}`);
  }
  if (domain === "autopilot") lines.push("", AUTOPILOT_GUIDE_HINT);
  return lines.join("\n");
}

export function formatCommandHelp(cmd: CommandMetadata): string {
  const posPart = (cmd.positionalArgs ?? [])
    .map((p) => (cmd.inputSchema.properties?.[p]?.type === "array" ? `<${p}...>` : `<${p}>`))
    .join(" ");
  const displayAction = formatActionDisplay(cmd.action);
  const usage = `Usage: mira ${cmd.domain} ${displayAction}${posPart ? ` ${posPart}` : ""} [options] [--json]`;
  const lines: string[] = [usage, "", cmd.description];

  const props = cmd.inputSchema.properties ?? {};
  const required = new Set(cmd.inputSchema.required ?? []);
  const entries = Object.entries(props);
  if (entries.length > 0) {
    lines.push("", "Options:");
    for (const [key, prop] of entries) {
      const typeLabel = prop.type ?? "any";
      const reqLabel = required.has(key) ? " (required)" : "";
      const desc = prop.description ? ` - ${prop.description}` : "";
      lines.push(`  --${key} <${typeLabel}>${reqLabel}${desc}`);
    }
  }
  lines.push("  --json            Output machine-readable JSON");
  lines.push("  --help, -h        Show this help message");
  return lines.join("\n");
}

const CLEAN_GROUP_LABELS: ReadonlyArray<readonly [string, string]> = [
  ["archivable", "Ready to archive"],
  ["superseded", "Superseded by a newer session"],
  ["orphanedPrs", "Open PR with no active session"],
  ["needsWrapUp", "Needs wrap-up"],
  ["pendingWork", "Open todos or pending reminder"],
  ["undetermined", "Undetermined"],
];

function formatCleanResult(rec: Record<string, unknown>): string {
  const mode = String(rec.mode);
  const verb = mode === "dispose" ? "delete" : "archive";
  const lines: string[] = [];
  if (rec.dryRun === true) {
    lines.push(`Dry run: ${rec.cleanedCount} session(s) would be ${verb}d`);
  } else {
    lines.push(`${verb === "delete" ? "Deleted" : "Archived"} ${rec.cleanedCount} session(s)`);
  }
  const groups =
    rec.groups && typeof rec.groups === "object"
      ? (rec.groups as Record<string, unknown>)
      : undefined;
  if (groups) {
    for (const [key, label] of CLEAN_GROUP_LABELS) {
      const ids = Array.isArray(groups[key]) ? (groups[key] as unknown[]) : [];
      lines.push(`${label} (${ids.length}):`);
      for (const id of ids) lines.push(`  • ${String(id)}`);
    }
  } else {
    for (const id of rec.sessionIds as unknown[]) lines.push(`  • ${String(id)}`);
  }
  const counts =
    rec.archivedCounts && typeof rec.archivedCounts === "object"
      ? (rec.archivedCounts as Record<string, unknown>)
      : undefined;
  if (counts) {
    lines.push(
      `By group: archivable ${Number(counts.archivable) || 0}, superseded ${Number(counts.superseded) || 0}, orphanedPrs ${Number(counts.orphanedPrs) || 0}`,
    );
  }
  const skipped: string[] = [];
  if (Number(rec.skippedPinnedCount) > 0) skipped.push(`${rec.skippedPinnedCount} pinned`);
  if (Number(rec.skippedActiveCount) > 0) skipped.push(`${rec.skippedActiveCount} active`);
  if (Number(rec.skippedUndeliveredCount) > 0) {
    skipped.push(`${rec.skippedUndeliveredCount} with unfinished work`);
  }
  if (skipped.length > 0) lines.push(`Skipped: ${skipped.join(", ")}`);
  if (Array.isArray(rec.skippedUndelivered)) {
    for (const item of rec.skippedUndelivered as {
      readonly sessionId: string;
      readonly reasons: readonly string[];
    }[]) {
      lines.push(`  • ${item.sessionId}: ${item.reasons.join("; ")}`);
    }
  }
  return lines.join("\n");
}

interface DoctorIssueHumanRow {
  readonly key?: string;
  readonly layer?: string;
  readonly severity?: string;
  readonly category?: string;
  readonly reason?: string;
  readonly fix?: string;
  readonly fixable?: boolean;
  readonly filePath?: string;
}

interface DoctorFileGroupHumanRow {
  readonly filePath?: string;
  readonly layer?: string;
  readonly issues?: readonly DoctorIssueHumanRow[];
}

function groupDoctorIssuesForCli(
  issues: readonly DoctorIssueHumanRow[],
  rawGroups?: unknown,
): DoctorFileGroupHumanRow[] {
  if (Array.isArray(rawGroups) && rawGroups.length > 0) {
    return rawGroups as DoctorFileGroupHumanRow[];
  }
  const byFile = new Map<
    string,
    { filePath: string; layer: string; issues: DoctorIssueHumanRow[] }
  >();
  for (const issue of issues) {
    const filePath =
      typeof issue.filePath === "string" && issue.filePath.length > 0
        ? issue.filePath
        : `(${issue.layer ?? "config"})`;
    const existing = byFile.get(filePath);
    if (existing) {
      existing.issues.push(issue);
    } else {
      byFile.set(filePath, {
        filePath,
        layer: issue.layer ?? "config",
        issues: [issue],
      });
    }
  }
  return [...byFile.values()];
}

function formatDoctorGroupsLines(
  groups: readonly DoctorFileGroupHumanRow[],
  indent = "",
): string[] {
  const lines: string[] = [];
  for (const group of groups) {
    const groupIssues = Array.isArray(group.issues) ? group.issues : [];
    const fileLabel = group.filePath ?? `(${group.layer ?? "config"})`;
    const layerLabel = group.layer ? ` [${group.layer}]` : "";
    lines.push(
      `${indent}${fileLabel}${layerLabel} (${groupIssues.length} ${groupIssues.length === 1 ? "issue" : "issues"}):`,
    );
    for (const issue of groupIssues) {
      const category = issue.category ?? "invalid";
      const severitySuffix =
        issue.severity === "error" ? " (error)" : "";
      lines.push(
        `${indent}  • ${issue.key ?? "(root)"} [${category}]${severitySuffix}`,
      );
      if (issue.reason) {
        lines.push(`${indent}    Reason: ${issue.reason}`);
      }
      if (issue.fix) {
        lines.push(`${indent}    Fix:    ${issue.fix}`);
      }
    }
  }
  return lines;
}

function formatConfigDoctorResult(rec: Record<string, unknown>): string {
  const checkedFiles = rec.checkedFiles as Array<{
    readonly layer?: string;
    readonly path?: string;
    readonly exists?: boolean;
  }>;
  const issues = rec.issues as DoctorIssueHumanRow[];
  const loadedFiles = checkedFiles.filter((f) => f.exists === true);
  if (issues.length === 0) {
    const lines = [
      `Configuration healthy (${checkedFiles.length} ${checkedFiles.length === 1 ? "layer" : "layers"} checked, ${loadedFiles.length} loaded, 0 issues).`,
    ];
    for (const file of loadedFiles) {
      lines.push(`  ✓ ${file.path ?? ""} [${file.layer ?? "config"}]`);
    }
    return lines.join("\n");
  }

  const groups = groupDoctorIssuesForCli(issues, rec.groups);
  const fixableCount = issues.filter((i) => i.fixable === true).length;
  const fixableSummary =
    fixableCount > 0 ? `; ${fixableCount} auto-fixable` : "";
  const lines = [
    `Found ${issues.length} configuration ${issues.length === 1 ? "issue" : "issues"} across ${groups.length} ${groups.length === 1 ? "file" : "files"} (${checkedFiles.length} ${checkedFiles.length === 1 ? "layer" : "layers"} checked, ${loadedFiles.length} loaded${fixableSummary}):`,
    ...formatDoctorGroupsLines(groups),
  ];
  return lines.join("\n");
}

function formatConfigDoctorFixResult(rec: Record<string, unknown>): string {
  const dryRun = rec.dryRun === true;
  const actionCount = Number(rec.actionCount ?? 0);
  const files = rec.files as Array<{
    readonly filePath?: string;
    readonly layer?: string;
    readonly backupPath?: string;
    readonly actions?: ReadonlyArray<{
      readonly key?: string;
      readonly kind?: string;
      readonly replacementKey?: string;
      readonly summary?: string;
    }>;
  }>;
  const remainingIssues = rec.remainingIssues as DoctorIssueHumanRow[];
  const lines: string[] = [];

  if (actionCount === 0 || files.length === 0) {
    lines.push(
      dryRun
        ? "Dry run: no deterministic configuration migrations to apply."
        : "No deterministic configuration migrations to apply.",
    );
  } else {
    lines.push(
      dryRun
        ? `Dry run: planned ${actionCount} ${actionCount === 1 ? "migration" : "migrations"} across ${files.length} ${files.length === 1 ? "file" : "files"} (no files modified):`
        : `Applied ${actionCount} ${actionCount === 1 ? "migration" : "migrations"} across ${files.length} ${files.length === 1 ? "file" : "files"}:`,
    );
    for (const file of files) {
      const layerLabel = file.layer ? ` [${file.layer}]` : "";
      lines.push(`${file.filePath ?? ""}${layerLabel}:`);
      if (!dryRun && file.backupPath) {
        lines.push(`  Backup: ${file.backupPath}`);
      } else if (dryRun && file.filePath) {
        lines.push(`  Backup: ${file.filePath}.bak.<timestamp> (created on apply)`);
      }
      for (const act of file.actions ?? []) {
        const arrow =
          act.kind === "moved" && act.replacementKey
            ? ` -> ${act.replacementKey}`
            : "";
        lines.push(
          `  ✓ ${act.key ?? ""}${arrow}${act.summary ? `: ${act.summary}` : ""}`,
        );
      }
    }
  }

  if (remainingIssues.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push(
      `Remaining issues requiring manual attention (${remainingIssues.length}):`,
    );
    const remainingGroups = groupDoctorIssuesForCli(remainingIssues);
    lines.push(...formatDoctorGroupsLines(remainingGroups, "  "));
  }

  return lines.join("\n");
}
export function formatAutopilotSuggestionHint(result: unknown): string | undefined {
  if (result === null || typeof result !== "object" || Array.isArray(result)) {
    return undefined;
  }
  if (!("autopilotSuggestion" in result)) return undefined;
  const suggestion = result.autopilotSuggestion;
  if (
    suggestion === null ||
    typeof suggestion !== "object" ||
    Array.isArray(suggestion)
  ) {
    return undefined;
  }
  const message =
    "message" in suggestion && typeof suggestion.message === "string"
      ? suggestion.message.trim()
      : "";
  const command =
    "command" in suggestion && typeof suggestion.command === "string"
      ? suggestion.command.trim()
      : "";
  const text =
    message && command && !message.includes(command)
      ? `${message} ${command}`
      : message || command;
  if (!text) return undefined;
  return `Hint: ${text.replace(/\s+/g, " ")}`;
}

function formatWaitDuration(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) {
    return sec > 0 ? `${totalMin}m ${String(sec).padStart(2, "0")}s` : `${totalMin}m`;
  }
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${hours}h ${String(min).padStart(2, "0")}m`;
}

function isAgentQueueInfoLike(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.reason === "string" &&
    typeof r.queuedAt === "number" &&
    typeof r.inUse === "number" &&
    (r.limit === null || typeof r.limit === "number") &&
    typeof r.totalQueued === "number" &&
    Array.isArray(r.holders)
  );
}

function isSessionAgentQueueLike(v: unknown): v is Record<string, unknown> {
  return (
    typeof v === "object" &&
    v !== null &&
    typeof (v as Record<string, unknown>).running === "number" &&
    typeof (v as Record<string, unknown>).waitingApproval === "number" &&
    typeof (v as Record<string, unknown>).queued === "number" &&
    Array.isArray((v as Record<string, unknown>).items)
  );
}

function isAutopilotItemUserWaitLike(v: unknown): v is {
  readonly reason: "ask" | "approval";
  readonly title?: string;
  readonly since: number;
  readonly sessionId: string;
  readonly requestId: string;
  readonly count: number;
} {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    (r.reason === "ask" || r.reason === "approval") &&
    typeof r.since === "number" &&
    typeof r.sessionId === "string" &&
    typeof r.requestId === "string" &&
    typeof r.count === "number"
  );
}

function isAutopilotQueueHoldLike(v: unknown): v is Record<string, unknown> {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.since === "number" &&
    typeof r.queued === "number" &&
    typeof r.inUse === "number" &&
    (r.limit === null || typeof r.limit === "number") &&
    typeof r.resumeAt === "number"
  );
}

function isAutopilotStatusLike(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.cwd === "string" &&
    typeof r.enabled === "boolean" &&
    (r.mode === "rolling" || r.mode === "batch") &&
    typeof r.batchSize === "number" &&
    typeof r.batch === "number" &&
    Array.isArray(r.items) &&
    typeof r.progress === "object" &&
    r.progress !== null
  );
}

function isAutopilotDriverSupersededLike(
  v: unknown,
): v is { readonly driver?: { readonly id?: string; readonly label?: string }; readonly driverEpoch?: number } {
  return typeof v === "object" && v !== null;
}

function formatDriverLabel(
  driver: { readonly id?: string; readonly label?: string } | undefined,
): string {
  if (!driver) return "unknown";
  if (driver.label && driver.id && driver.label !== driver.id) {
    return `${driver.label} (${driver.id})`;
  }
  return driver.label || driver.id || "unknown";
}

function isAutopilotSwitchDriverResultLike(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.ok === "boolean" &&
    typeof r.succeeded === "number" &&
    typeof r.failed === "number" &&
    Array.isArray(r.results)
  );
}

function formatAutopilotSwitchDriverResult(rec: Record<string, unknown>): string {
  const ok = rec.ok === true;
  const succeeded = Number(rec.succeeded ?? 0);
  const failed = Number(rec.failed ?? 0);
  const header = `switch-driver [${ok ? "ok" : "failed"}] (succeeded ${succeeded}, failed ${failed})`;
  const lines = [header];
  const results = Array.isArray(rec.results) ? rec.results : [];
  for (const entry of results) {
    if (!entry || typeof entry !== "object") continue;
    const item = entry as Record<string, unknown>;
    const cwd = String(item.cwd ?? "?");
    if (item.ok === true) {
      const prev = formatDriverLabel(item.previousDriver as { id?: string; label?: string } | undefined);
      const next = formatDriverLabel(item.driver as { id?: string; label?: string } | undefined);
      const epochPart = typeof item.driverEpoch === "number" ? `epoch ${item.driverEpoch}` : "epoch ?";
      const cursorPart = typeof item.cursor === "number" ? `cursor ${item.cursor}` : "cursor ?";
      const inFlight = Array.isArray(item.items) ? item.items.length : 0;
      const pendingCount = Array.isArray(item.pending) ? item.pending.length : 0;
      lines.push(
        `  ✓ ${cwd} ${prev} -> ${next} (${epochPart}, ${cursorPart}, ${inFlight} in flight, ${pendingCount} pending)`,
      );
    } else {
      const err =
        item.error && typeof item.error === "object"
          ? (item.error as { code?: string; message?: string })
          : undefined;
      const codePart = err?.code ? `[${err.code}] ` : "";
      const msgPart = err?.message ?? "unknown error";
      const driverPart = item.driver
        ? ` (current driver: ${formatDriverLabel(item.driver as { id?: string; label?: string })}${typeof item.driverEpoch === "number" ? `, epoch ${item.driverEpoch}` : ""})`
        : "";
      lines.push(`  ✗ ${cwd} ${codePart}${msgPart}${driverPart}`);
    }
  }
  return lines.join("\n");
}

function isAutopilotNextSingleLike(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    typeof r.cwd === "string" &&
    Array.isArray(r.events) &&
    typeof r.timedOut === "boolean" &&
    isAutopilotDriverSupersededLike(r.superseded)
  );
}

function isAutopilotNextMultiLike(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  const r = v as Record<string, unknown>;
  return (
    Array.isArray(r.projects) &&
    typeof r.cursors === "object" &&
    r.cursors !== null &&
    typeof r.timedOut === "boolean" &&
    typeof r.active === "number"
  );
}

function formatAutopilotSupersededLine(
  cwd: string,
  superseded: { readonly driver?: { readonly id?: string; readonly label?: string }; readonly driverEpoch?: number },
): string {
  const epochPart = typeof superseded.driverEpoch === "number" ? ` (epoch ${superseded.driverEpoch})` : "";
  return `${cwd} [superseded] current driver: ${formatDriverLabel(superseded.driver)}${epochPart}`;
}

function formatAutopilotStatusLines(
  rec: Record<string, unknown>,
  indent = "  ",
): string[] {
  const enabled = rec.enabled === true;
  const stoppedReason =
    typeof rec.stoppedReason === "string" && rec.stoppedReason
      ? `: ${rec.stoppedReason}`
      : "";
  const stateLabel = enabled ? "running" : `stopped${stoppedReason}`;
  const driver =
    rec.driver && typeof rec.driver === "object"
      ? (rec.driver as { readonly id?: string; readonly label?: string })
      : undefined;
  const driverPart = driver?.label || driver?.id ? `, driver ${driver.label || driver.id}` : "";
  const epochPart = typeof rec.driverEpoch === "number" ? `, epoch ${rec.driverEpoch}` : "";
  const lines = [
    `${String(rec.cwd)} [${stateLabel}] (${String(rec.mode)}, batchSize ${String(rec.batchSize)}, batch ${String(rec.batch)}${driverPart}${epochPart})`,
  ];
  if (rec.alreadyRunning === true) {
    const msg =
      typeof rec.message === "string" && rec.message
        ? rec.message
        : "already running — nothing changed";
    lines.push(`${indent}notice: ${msg}`);
    if (typeof rec.switchCommand === "string" && rec.switchCommand) {
      lines.push(`${indent}switch: ${rec.switchCommand}`);
    }
  }
  const progress = rec.progress as {
    readonly done?: number;
    readonly running?: number;
    readonly awaitingUser?: number;
    readonly remaining?: number;
    readonly failed?: number;
    readonly target?: number;
  };
  const progParts = [
    `done ${Number(progress.done ?? 0)}`,
    `running ${Number(progress.running ?? 0)}`,
  ];
  if (typeof progress.awaitingUser === "number" && progress.awaitingUser > 0) {
    progParts.push(`waiting for you ${progress.awaitingUser}`);
  }
  progParts.push(`remaining ${Number(progress.remaining ?? 0)}`);
  if (typeof progress.failed === "number" && progress.failed > 0) {
    progParts.push(`failed ${progress.failed}`);
  }
  if (typeof progress.target === "number") {
    progParts.push(`target ${progress.target}`);
  }
  lines.push(`${indent}progress: ${progParts.join(", ")}`);
  if (rec.issueScope && typeof rec.issueScope === "object") {
    const { outsideReady } = rec.issueScope as { readonly outsideReady?: number };
    const outside =
      typeof outsideReady === "number" ? `, ${outsideReady} more ready outside the limit` : "";
    lines.push(
      `${indent}scope: only the issues it was started with${outside} (clear-scope works on all)`,
    );
  }
  if (
    rec.draining &&
    typeof rec.draining === "object" &&
    typeof (rec.draining as { remaining?: unknown }).remaining === "number"
  ) {
    lines.push(
      `${indent}draining: ${String((rec.draining as { remaining: number }).remaining)} left (not starting new issues)`,
    );
  }
  if (isAutopilotQueueHoldLike(rec.queueHold)) {
    const qh = rec.queueHold;
    const occupancy =
      typeof qh.limit === "number" ? `${Number(qh.inUse)}/${qh.limit}` : `${Number(qh.inUse)}`;
    const waited = formatWaitDuration(Date.now() - Number(qh.since));
    lines.push(
      `${indent}held: teammate queue long — ${Number(qh.queued)} queued (${occupancy}), resumes at <= ${Number(qh.resumeAt)} (held ${waited})`,
    );
  }
  if (rec.waitingForSession === true) {
    lines.push(`${indent}waiting: waiting for active session slot`);
  }
  if (rec.standby === true) {
    lines.push(`${indent}standby: nothing is ready to start, watching for new issues`);
  }
  const held = (
    Array.isArray(rec.excludedCandidates)
      ? (rec.excludedCandidates as readonly {
          readonly issueId?: string;
          readonly reason?: string;
          readonly detail?: { readonly label?: string };
        }[])
      : []
  ).filter((entry) => entry.reason === "blocking_label");
  if (held.length > 0) {
    lines.push(
      `${indent}held by label (${held.length}): ${held.map((entry) => `${entry.issueId} [${entry.detail?.label ?? "?"}]`).join(", ")}`,
    );
  }
  if (
    rec.awaitingBatchApproval &&
    typeof rec.awaitingBatchApproval === "object" &&
    typeof (rec.awaitingBatchApproval as { nextBatch?: unknown }).nextBatch === "number"
  ) {
    const ab = rec.awaitingBatchApproval as {
      readonly nextBatch: number;
      readonly candidates?: readonly unknown[];
    };
    const count = Array.isArray(ab.candidates) ? ab.candidates.length : 0;
    lines.push(
      `${indent}awaiting batch approval: batch ${ab.nextBatch} (${count} candidates)`,
    );
  }
  const items = rec.items as Array<{
    readonly issueId?: string;
    readonly state?: string;
    readonly title?: string;
    readonly sessionId?: string;
    readonly startedAt?: number;
    readonly userWait?: unknown;
  }>;
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const startedPart =
      typeof item.startedAt === "number" && Number.isFinite(item.startedAt) && item.startedAt > 0
        ? ` (started ${new Date(item.startedAt).toISOString()})`
        : "";
    const uw =
      item.state === "running" && isAutopilotItemUserWaitLike(item.userWait)
        ? item.userWait
        : undefined;
    if (uw) {
      const kindLabel = uw.reason === "approval" ? "approval" : "question";
      const waited = formatWaitDuration(Date.now() - uw.since);
      const titlePart = uw.title ? `: ${uw.title}` : "";
      const countPart = uw.count > 1 ? ` (+${uw.count - 1} more)` : "";
      const sessionPart =
        uw.sessionId && uw.sessionId !== item.sessionId
          ? ` · session ${uw.sessionId}`
          : "";
      lines.push(
        `${indent}• ${String(item.issueId ?? "?")} [waiting for you] ${String(item.title ?? "")}${startedPart}`.trimEnd(),
      );
      lines.push(
        `${indent}    ${kindLabel}${titlePart}${countPart} (waiting ${waited}${sessionPart})`,
      );
    } else {
      lines.push(
        `${indent}• ${String(item.issueId ?? "?")} [${String(item.state ?? "?")}] ${String(item.title ?? "")}${startedPart}`.trimEnd(),
      );
    }
  }
  const takenOver = Array.isArray(rec.takenOver)
    ? (rec.takenOver as Array<{
        readonly issueId?: string;
        readonly sessionId?: string;
        readonly title?: string;
      }>)
    : [];
  if (takenOver.length > 0) {
    lines.push(`${indent}taken over (${takenOver.length} can be handed back):`);
    for (const item of takenOver) {
      if (!item || typeof item !== "object") continue;
      const sid = item.sessionId ? ` (${item.sessionId})` : "";
      lines.push(
        `${indent}  • ${String(item.issueId ?? "?")}${sid} ${String(item.title ?? "")}`.trimEnd(),
      );
    }
  }
  return lines;
}

function formatQueueReason(reason: string): string {
  if (reason === "global_capacity") return "global capacity";
  if (reason === "project_capacity") return "project capacity";
  if (reason === "waiting_review_target") return "waiting for review target";
  return reason;
}

function formatAgentQueueLines(
  queue: Record<string, unknown>,
  indent = "    ",
): string[] {
  const reason = formatQueueReason(String(queue.reason));
  const resuming = queue.resuming === true ? " [resuming]" : "";
  const inUse = Number(queue.inUse);
  const occupancy =
    typeof queue.limit === "number" ? `${inUse}/${queue.limit}` : `${inUse}`;
  const totalQueued = Number(queue.totalQueued);
  const waited = formatWaitDuration(Date.now() - Number(queue.queuedAt));
  const pos =
    typeof queue.ahead === "number"
      ? `ahead ${queue.ahead} / total ${totalQueued}`
      : `total queued ${totalQueued}`;
  const lines = [
    `${indent}queue${resuming}: ${reason} (${occupancy}) · waited ${waited} · ${pos}`,
  ];
  const waitingFor = Array.isArray(queue.waitingFor)
    ? (queue.waitingFor as Array<{ readonly name?: string; readonly agentId?: string }>)
    : [];
  if (waitingFor.length > 0) {
    const names = waitingFor
      .map((w) => w.name || w.agentId || "?")
      .join(", ");
    lines.push(`${indent}waiting for: ${names}`);
  }
  const holders = Array.isArray(queue.holders)
    ? (queue.holders as Array<{
        readonly name?: string;
        readonly agentId?: string;
        readonly role?: string;
        readonly projectName?: string;
        readonly sessionTitle?: string;
      }>)
    : [];
  if (holders.length > 0) {
    const holderText = holders
      .map((h) => {
        const meta = [h.role, h.projectName, h.sessionTitle]
          .filter((x): x is string => typeof x === "string" && x.length > 0)
          .join(", ");
        return meta ? `${h.name || h.agentId || "?"} (${meta})` : h.name || h.agentId || "?";
      })
      .join(", ");
    lines.push(`${indent}holders: ${holderText}`);
  }
  const tuning =
    queue.tuning && typeof queue.tuning === "object"
      ? (queue.tuning as { readonly configKey?: string; readonly showAt?: number })
      : undefined;
  if (
    tuning?.configKey &&
    typeof tuning.showAt === "number" &&
    Date.now() >= tuning.showAt
  ) {
    lines.push(`${indent}hint: consider raising ${tuning.configKey}`);
  }
  return lines;
}

function formatSessionAgentQueueLines(
  aq: Record<string, unknown>,
  indent = "    ",
): string[] {
  const lines = [
    `${indent}agent queue: running ${Number(aq.running)}, waiting approval ${Number(aq.waitingApproval)}, queued ${Number(aq.queued)}`,
  ];
  const items = Array.isArray(aq.items)
    ? (aq.items as Array<{
        readonly agentId?: string;
        readonly name?: string;
        readonly role?: string;
        readonly queue?: unknown;
      }>)
    : [];
  for (const item of items) {
    const label = `${item.name || item.agentId || "?"}${item.role ? ` (${item.role})` : ""}`;
    lines.push(`${indent}  - ${label}`);
    if (isAgentQueueInfoLike(item.queue)) {
      lines.push(...formatAgentQueueLines(item.queue, `${indent}    `));
    }
  }
  return lines;
}

function formatStorageBytes(bytes: number | null | undefined): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"] as const;
  let value = bytes / 1024;
  let idx = 0;
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024;
    idx++;
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`;
}

function storageLabelText(label: unknown): string {
  if (typeof label === "string") return label;
  if (label && typeof label === "object") {
    const rec = label as { readonly en?: unknown; readonly zh?: unknown };
    if (typeof rec.en === "string" && rec.en.trim()) return rec.en;
    if (typeof rec.zh === "string" && rec.zh.trim()) return rec.zh;
  }
  return "";
}

function isUsageOverviewLike(rec: Record<string, unknown>): boolean {
  return (
    (rec.range === "today" || rec.range === "7d" || rec.range === "30d") &&
    typeof rec.fromDay === "string" &&
    typeof rec.toDay === "string" &&
    typeof rec.completeSinceDay === "string" &&
    rec.totals !== null &&
    typeof rec.totals === "object" &&
    Array.isArray(rec.days) &&
    Array.isArray(rec.projects) &&
    Array.isArray(rec.models) &&
    Array.isArray(rec.sessions)
  );
}

function formatUsageCostText(
  knownCostUsd: number,
  unpricedTokens: number,
  unpricedEvents: number,
): string {
  const hasUnpriced = unpricedTokens > 0 || unpricedEvents > 0;
  if (!hasUnpriced) {
    return formatUsageUsd(knownCostUsd);
  }
  const unpricedLabel =
    unpricedTokens > 0
      ? `${formatTokenCount(unpricedTokens, "en")} unpriced`
      : `${unpricedEvents} unpriced`;
  if (knownCostUsd > 0) {
    return `${formatUsageUsd(knownCostUsd)} + ${unpricedLabel}`;
  }
  return unpricedLabel;
}

function formatUsageOverview(rec: Record<string, unknown>): string {
  const range = String(rec.range ?? "7d");
  const fromDay = String(rec.fromDay ?? "");
  const toDay = String(rec.toDay ?? "");
  const timezone = typeof rec.timezone === "string" ? rec.timezone : "local";
  const completeSinceDay = String(rec.completeSinceDay ?? "");
  const earliestDataDay =
    typeof rec.earliestDataDay === "string" ? rec.earliestDataDay : undefined;
  const backfill =
    rec.backfill && typeof rec.backfill === "object"
      ? (rec.backfill as Record<string, unknown>)
      : undefined;
  const totals = rec.totals as Record<string, unknown>;
  const days = rec.days as Array<Record<string, unknown>>;
  const projects = rec.projects as Array<Record<string, unknown>>;
  const models = rec.models as Array<Record<string, unknown>>;
  const sessions = rec.sessions as Array<Record<string, unknown>>;

  const num = (obj: Record<string, unknown>, key: string): number =>
    typeof obj[key] === "number" && Number.isFinite(obj[key] as number)
      ? (obj[key] as number)
      : 0;
  const tok = (n: number): string => formatTokenCount(n, "en");

  const lines: string[] = [];
  lines.push(
    `Usage overview (${range}: ${fromDay} to ${toDay}, timezone: ${timezone})`,
  );
  if (earliestDataDay && earliestDataDay < completeSinceDay) {
    lines.push(
      `Complete since: ${completeSinceDay} (includes retained history from ${earliestDataDay})`,
    );
  } else {
    lines.push(`Complete since: ${completeSinceDay}`);
  }
  if (backfill && backfill.done === false) {
    const pct = Math.floor(num(backfill, "progress") * 100);
    lines.push(`History indexing: ${pct}% (numbers will update as it finishes)`);
  }

  const totalTokens = num(totals, "totalTokens");
  const knownCost = num(totals, "knownCostUsd");
  const unpricedTokens = num(totals, "unpricedTokens");
  const unpricedEvents = num(totals, "unpricedEvents");
  lines.push(
    `Total: ${tok(totalTokens)} tokens · ${formatUsageCostText(knownCost, unpricedTokens, unpricedEvents)}`,
  );
  const parts: string[] = [];
  const inTok = num(totals, "inputTokens");
  const outTok = num(totals, "outputTokens");
  const cacheRead = num(totals, "cacheReadTokens");
  const cacheWrite = num(totals, "cacheWriteTokens");
  const reasoning = num(totals, "reasoningTokens");
  if (inTok > 0) parts.push(`input ${tok(inTok)}`);
  if (outTok > 0) parts.push(`output ${tok(outTok)}`);
  if (cacheRead > 0) parts.push(`cache read ${tok(cacheRead)}`);
  if (cacheWrite > 0) parts.push(`cache write ${tok(cacheWrite)}`);
  if (reasoning > 0) parts.push(`reasoning ${tok(reasoning)}`);
  if (parts.length > 0) {
    lines.push(`  ${parts.join(" · ")}`);
  }

  const activeDays = days.filter((d) => num(d, "eventsCount") > 0);
  if (activeDays.length > 0) {
    lines.push("By day:");
    for (const d of activeDays) {
      lines.push(
        `  ${String(d.day ?? "")}: ${tok(num(d, "totalTokens"))} · ${formatUsageCostText(num(d, "knownCostUsd"), num(d, "unpricedTokens"), num(d, "unpricedEvents"))}`,
      );
    }
  }
  if (projects.length > 0) {
    lines.push("Top projects:");
    for (const p of projects) {
      const label =
        typeof p.projectCwd === "string" && p.projectCwd.length > 0
          ? p.projectCwd
          : "(no project)";
      lines.push(
        `  • ${label}: ${tok(num(p, "totalTokens"))} · ${formatUsageCostText(num(p, "knownCostUsd"), num(p, "unpricedTokens"), num(p, "unpricedEvents"))} (${num(p, "sessionCount")} thread(s))`,
      );
    }
  }
  if (models.length > 0) {
    lines.push("Top models:");
    for (const m of models) {
      const source = String(m.modelSource ?? "unknown");
      const model = String(m.model ?? "unknown");
      lines.push(
        `  • ${source}/${model}: ${tok(num(m, "totalTokens"))} · ${formatUsageCostText(num(m, "knownCostUsd"), num(m, "unpricedTokens"), num(m, "unpricedEvents"))}`,
      );
    }
  }
  if (sessions.length > 0) {
    lines.push("Top threads:");
    for (const s of sessions) {
      const deleted = s.deleted === true;
      const baseTitle =
        typeof s.title === "string" && s.title.trim().length > 0
          ? s.title.trim()
          : deleted
            ? "Deleted thread"
            : String(s.sessionId ?? "");
      const suffix = deleted ? " [deleted]" : "";
      lines.push(
        `  • ${baseTitle}${suffix}: ${tok(num(s, "totalTokens"))} · ${formatUsageCostText(num(s, "knownCostUsd"), num(s, "unpricedTokens"), num(s, "unpricedEvents"))}`,
      );
    }
  }
  return lines.join("\n");
}

function formatStorageOverview(rec: Record<string, unknown>): string {
  const scanning = rec.scanning === true;
  const scannedAt = typeof rec.scannedAt === "number" ? rec.scannedAt : null;
  const totalBytes = typeof rec.totalBytes === "number" ? rec.totalBytes : 0;
  const reclaimableBytes =
    typeof rec.reclaimableBytes === "number" ? rec.reclaimableBytes : 0;
  const areas = Array.isArray(rec.areas)
    ? (rec.areas as Array<Record<string, unknown>>)
    : [];
  const categories = Array.isArray(rec.categories)
    ? (rec.categories as Array<Record<string, unknown>>)
    : [];

  const lines: string[] = [];
  const statusTag = scanning
    ? "scanning in background..."
    : scannedAt !== null
      ? `scanned ${new Date(scannedAt).toISOString()}`
      : "not scanned yet";
  lines.push(
    `Storage overview (${statusTag}): total ${formatStorageBytes(totalBytes)}, reclaimable ${formatStorageBytes(reclaimableBytes)}`,
  );
  const compression = rec.compression as StorageCompressionStatus | undefined;
  if (compression) {
    const stateText = {
      running: `running, ${Math.floor(compression.progress * 100)}%`,
      waiting: "waiting for running sessions before freeing disk space",
      done: "done",
    }[compression.state];
    lines.push(
      `Record compression: ${stateText}, saved ${formatStorageBytes(compression.savedBytes)}`,
    );
  }
  if (areas.length > 0) {
    lines.push("Areas:");
    for (const a of areas) {
      const name = storageLabelText(a.label) || String(a.id ?? "");
      const sizeText = formatStorageBytes(
        typeof a.bytes === "number" ? a.bytes : null,
      );
      const errText = typeof a.error === "string" ? ` [error: ${a.error}]` : "";
      lines.push(`  • ${name} (${String(a.id ?? "")}): ${sizeText}${errText}`);
    }
  }
  if (categories.length > 0) {
    lines.push("Categories:");
    for (const c of categories) {
      const name = storageLabelText(c.label) || String(c.id ?? "");
      const sizeText = formatStorageBytes(
        typeof c.reclaimableBytes === "number" ? c.reclaimableBytes : null,
      );
      const countText =
        typeof c.itemCount === "number" ? `${c.itemCount} item(s)` : "—";
      const permTag = c.content === true ? " [permanent]" : "";
      lines.push(
        `  • ${String(c.id ?? "")} — ${name}${permTag}: ${countText}, ${sizeText}`,
      );
    }
  }
  return lines.join("\n");
}

function formatStoragePreview(rec: Record<string, unknown>): string {
  const planId = String(rec.planId ?? "");
  const olderThanDays =
    typeof rec.olderThanDays === "number" ? rec.olderThanDays : 30;
  const itemCount = typeof rec.itemCount === "number" ? rec.itemCount : 0;
  const bytes = typeof rec.bytes === "number" ? rec.bytes : 0;
  const requiresPerm = rec.requiresPermanentConfirmation === true;
  const categories = Array.isArray(rec.categories)
    ? (rec.categories as Array<Record<string, unknown>>)
    : [];

  const lines: string[] = [
    `Storage preview (plan ${planId}, olderThanDays=${olderThanDays}): ${itemCount} item(s), ${formatStorageBytes(bytes)}`,
  ];
  if (requiresPerm) {
    lines.push(
      "  ! Includes permanent session content (must be confirmed in the Mira app).",
    );
  }
  for (const cat of categories) {
    const id = String(cat.id ?? "");
    const cCount = typeof cat.itemCount === "number" ? cat.itemCount : 0;
    const cBytes = typeof cat.bytes === "number" ? cat.bytes : 0;
    const keptCount = typeof cat.keptCount === "number" ? cat.keptCount : 0;
    const permTag = cat.content === true ? " [permanent]" : "";
    lines.push(
      `  • ${id}${permTag}: ${cCount} to clean (${formatStorageBytes(cBytes)}), ${keptCount} kept`,
    );
    if (typeof cat.error === "string") {
      lines.push(`    error: ${cat.error}`);
    }
    const items = Array.isArray(cat.items)
      ? (cat.items as Array<Record<string, unknown>>)
      : [];
    for (const item of items.slice(0, 10)) {
      lines.push(
        `    - ${String(item.label ?? item.id ?? "")} (${formatStorageBytes(typeof item.bytes === "number" ? item.bytes : null)})`,
      );
    }
    if (cCount > 10) {
      lines.push(`    ... and ${cCount - 10} more item(s)`);
    }
    const kept = Array.isArray(cat.kept)
      ? (cat.kept as Array<Record<string, unknown>>)
      : [];
    for (const k of kept.slice(0, 10)) {
      const detail = typeof k.detail === "string" ? ` (${k.detail})` : "";
      lines.push(
        `    [kept:${String(k.reason ?? "unknown")}] ${String(k.label ?? k.id ?? "")}${detail}`,
      );
    }
    if (keptCount > 10) {
      lines.push(`    ... and ${keptCount - 10} more kept item(s)`);
    }
  }
  lines.push(`Run cleanup with: mira storage clean ${planId}`);
  return lines.join("\n");
}

function formatStorageRun(rec: Record<string, unknown>): string {
  const id = String(rec.id ?? "");
  const state = String(rec.state ?? "unknown");
  const trigger = String(rec.trigger ?? "manual");
  const total = typeof rec.total === "number" ? rec.total : 0;
  const processed = typeof rec.processed === "number" ? rec.processed : 0;
  const removed = typeof rec.removed === "number" ? rec.removed : 0;
  const skipped = typeof rec.skipped === "number" ? rec.skipped : 0;
  const failed = typeof rec.failed === "number" ? rec.failed : 0;
  const freedBytes = typeof rec.freedBytes === "number" ? rec.freedBytes : 0;

  const lines: string[] = [
    `Storage run ${id} [${state}] (${trigger}): ${processed}/${total} processed — removed ${removed}, skipped ${skipped}, failed ${failed}, freed ${formatStorageBytes(freedBytes)}`,
  ];
  if (state === "awaiting_confirmation") {
    lines.push(
      `This cleanup includes permanent session content and cannot be confirmed from the CLI. Please confirm in the Mira app (desktop or mobile) for run ${id}.`,
    );
    lines.push(`To cancel instead: mira storage cancel ${id}`);
  }
  const categories = Array.isArray(rec.categories)
    ? (rec.categories as Array<Record<string, unknown>>)
    : [];
  for (const c of categories) {
    const label = storageLabelText(c.label) || String(c.id ?? "");
    lines.push(
      `  • ${label}: removed ${Number(c.removed ?? 0)}, skipped ${Number(c.skipped ?? 0)}, failed ${Number(c.failed ?? 0)}, freed ${formatStorageBytes(typeof c.freedBytes === "number" ? c.freedBytes : 0)}`,
    );
  }
  if (rec.counts && typeof rec.counts === "object" && !Array.isArray(rec.counts)) {
    const entries = Object.entries(rec.counts as Record<string, unknown>).filter(
      ([, v]) => typeof v === "number",
    );
    if (entries.length > 0) {
      lines.push(
        `  Counts: ${entries.map(([k, v]) => `${k}=${String(v)}`).join(", ")}`,
      );
    }
  }
  const issues = Array.isArray(rec.issues)
    ? (rec.issues as Array<Record<string, unknown>>)
    : [];
  if (issues.length > 0) {
    lines.push(`Issues (${issues.length}):`);
    for (const issue of issues.slice(0, 20)) {
      const detailSuffix =
        typeof issue.detail === "string" && issue.detail.trim()
          ? ` (${issue.detail.trim()})`
          : "";
      lines.push(
        `  • [${String(issue.outcome ?? "skipped")}] ${String(issue.categoryId ?? "")} / ${String(issue.label ?? "")}: ${String(issue.reason ?? "")}${detailSuffix}`,
      );
    }
    if (issues.length > 20) {
      lines.push(`  ... and ${issues.length - 20} more issue(s)`);
    }
  }
  return lines.join("\n");
}

function formatStorageHistory(rec: Record<string, unknown>): string {
  const runs = Array.isArray(rec.runs)
    ? (rec.runs as Array<Record<string, unknown>>)
    : [];
  if (runs.length === 0) {
    return "Storage history: (no runs recorded yet)";
  }
  const lines: string[] = [`Storage history (${runs.length} run(s)):`];
  for (const r of runs) {
    const when =
      typeof r.startedAt === "number"
        ? new Date(r.startedAt).toISOString()
        : "?";
    const removed = Number(r.removed ?? 0);
    const skipped = Number(r.skipped ?? 0);
    const failed = Number(r.failed ?? 0);
    const freed = formatStorageBytes(
      typeof r.freedBytes === "number" ? r.freedBytes : 0,
    );
    lines.push(
      `  • ${when} [${String(r.trigger ?? "")}/${String(r.state ?? "")}] ${String(r.id ?? "")}: removed ${removed}, skipped ${skipped}, failed ${failed}, freed ${freed}`,
    );
  }
  return lines.join("\n");
}

function formatStoragePolicy(rec: Record<string, unknown>): string {
  const fmtRule = (name: string, val: unknown): string => {
    if (!val || typeof val !== "object") return `  • ${name}: (unknown)`;
    const r = val as { readonly enabled?: unknown; readonly days?: unknown };
    return `  • ${name}: ${r.enabled === true ? "enabled" : "disabled"}, retain ${String(r.days ?? "?")} day(s)`;
  };
  const lines: string[] = [
    "Storage automatic cleanup policy:",
    fmtRule("subagentSessions", rec.subagentSessions),
    fmtRule("subagentTranscripts", rec.subagentTranscripts),
    fmtRule("archivedTranscripts", rec.archivedTranscripts),
  ];
  const worktrees = rec.worktrees as { readonly archivedDays?: unknown } | undefined;
  if (worktrees && typeof worktrees.archivedDays === "number") {
    lines.push(
      `  • worktrees.archivedDays: ${worktrees.archivedDays} day(s)`,
    );
  }
  const fixedRules = Array.isArray(rec.fixedRules)
    ? (rec.fixedRules as Array<Record<string, unknown>>)
    : [];
  if (fixedRules.length > 0) {
    lines.push("Fixed rules:");
    for (const fr of fixedRules) {
      lines.push(`  • ${String(fr.id ?? "")}: ${String(fr.days ?? "?")} day(s)`);
    }
  }
  return lines.join("\n");
}

function isStorageOverviewLike(rec: Record<string, unknown>): boolean {
  return (
    typeof rec.scanning === "boolean" &&
    (rec.scannedAt === null || typeof rec.scannedAt === "number") &&
    typeof rec.totalBytes === "number" &&
    typeof rec.reclaimableBytes === "number" &&
    Array.isArray(rec.areas) &&
    Array.isArray(rec.categories)
  );
}

function isStoragePreviewLike(rec: Record<string, unknown>): boolean {
  return (
    typeof rec.planId === "string" &&
    typeof rec.expiresAt === "number" &&
    typeof rec.requiresPermanentConfirmation === "boolean" &&
    Array.isArray(rec.categories)
  );
}

function isStorageRunLike(rec: Record<string, unknown>): boolean {
  return (
    typeof rec.id === "string" &&
    (rec.trigger === "manual" ||
      rec.trigger === "automatic" ||
      rec.trigger === "compact") &&
    typeof rec.state === "string" &&
    typeof rec.freedBytes === "number" &&
    Array.isArray(rec.categories) &&
    Array.isArray(rec.issues)
  );
}

function isStorageHistoryLike(rec: Record<string, unknown>): boolean {
  if (!Array.isArray(rec.runs)) return false;
  const keys = Object.keys(rec);
  if (keys.length !== 1 || keys[0] !== "runs") return false;
  return (
    rec.runs.length === 0 ||
    (typeof rec.runs[0] === "object" &&
      rec.runs[0] !== null &&
      isStorageRunLike(rec.runs[0] as Record<string, unknown>))
  );
}

function isStoragePolicyLike(rec: Record<string, unknown>): boolean {
  return (
    typeof rec.subagentSessions === "object" &&
    rec.subagentSessions !== null &&
    typeof rec.subagentTranscripts === "object" &&
    rec.subagentTranscripts !== null &&
    typeof rec.archivedTranscripts === "object" &&
    rec.archivedTranscripts !== null &&
    Array.isArray(rec.fixedRules)
  );
}

async function followStorageRunToEnd(
  invoker: CoreInvoker,
  initialRun: Record<string, unknown>,
  io: CliIo,
  jsonMode: boolean,
): Promise<Record<string, unknown>> {
  let current = initialRun;
  let lastProcessed =
    typeof current.processed === "number" ? current.processed : -1;
  const runId = typeof current.id === "string" ? current.id : "";
  if (!runId) return current;

  const deadline = Date.now() + 10 * 60 * 1000;
  while (current.state === "running" && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 80));
    const next = (await invoker.call("storage.run", { runId })) as Record<
      string,
      unknown
    >;
    current = next;
    const processed =
      typeof current.processed === "number" ? current.processed : 0;
    const total = typeof current.total === "number" ? current.total : 0;
    if (!jsonMode && processed !== lastProcessed) {
      lastProcessed = processed;
      const freed = formatStorageBytes(
        typeof current.freedBytes === "number" ? current.freedBytes : 0,
      );
      io.stderr(
        `Cleaning... ${processed}/${total} (removed ${Number(current.removed ?? 0)}, skipped ${Number(current.skipped ?? 0)}, failed ${Number(current.failed ?? 0)}, freed ${freed})`,
      );
    }
  }
  return current;
}

export function formatHumanOutput(result: unknown): string {
  if (result === null || result === undefined) {
    return "(none)";
  }
  if (typeof result === "string") {
    return result;
  }
  if (typeof result === "number" || typeof result === "boolean") {
    return String(result);
  }
  if (Array.isArray(result)) {
    if (result.length === 0) {
      return "(empty)";
    }
    return result
      .map((item) => {
        if (typeof item === "object" && item !== null) {
          const rec = item as Record<string, unknown>;
          if (isAutopilotStatusLike(rec)) {
            const formatted = formatAutopilotStatusLines(rec, "    ");
            return [`• ${formatted[0]}`, ...formatted.slice(1)].join("\n");
          }
          if (
            typeof rec.id === "string" &&
            rec.kind === "decision" &&
            typeof rec.repoRoot === "string" &&
            typeof rec.summary === "string"
          ) {
            const dec =
              rec.decider && typeof rec.decider === "object"
                ? (rec.decider as { kind?: string; label?: string })
                : undefined;
            const decKind = dec?.kind ?? "session";
            const decLabel =
              decKind === "user"
                ? dec?.label || "用户"
                : decKind === "secretary"
                  ? dec?.label && dec.label !== "Mira 秘书"
                    ? `秘书(${dec.label})`
                    : "秘书"
                  : decKind === "external"
                    ? dec?.label && dec.label !== "外部驾驶员"
                      ? `外部驾驶员(${dec.label})`
                      : "外部驾驶员"
                    : dec?.label && dec.label !== "会话自身"
                      ? `会话(${dec.label})`
                      : "会话自身";
            const statusText =
              rec.status === "reversed"
                ? "已改判"
                : rec.status === "withdrawn"
                  ? "已撤回"
                  : "有效";
            const revText =
              rec.reversible === true
                ? "可撤回"
                : rec.reversible === false
                  ? typeof rec.irreversibleReason === "string" && rec.irreversibleReason
                    ? `不可撤回(${rec.irreversibleReason})`
                    : "不可撤回"
                  : "可撤回性未知";
            const seenTag = rec.seenAt === undefined ? " [未看]" : "";
            const deliv =
              rec.delivery && typeof rec.delivery === "object"
                ? (rec.delivery as { state?: string; error?: string })
                : undefined;
            const delivTag =
              deliv?.state === "undelivered"
                ? ` [未送达${deliv.error ? `: ${deliv.error}` : ""}]`
                : deliv?.state === "pending"
                  ? " [投递中]"
                  : deliv?.state === "delivered"
                    ? " [已送达]"
                    : "";
            const project = basename(rec.repoRoot);
            const headline =
              typeof rec.topic === "string" && typeof rec.choice === "string"
                ? `${rec.topic} → ${rec.choice}`
                : rec.summary;
            const metaParts = [
              `项目:${project}`,
              `决策者:${decLabel}`,
              `状态:${statusText}`,
              revText,
              ...(typeof rec.reversesId === "string" ? [`改判自:${rec.reversesId}`] : []),
              ...(typeof rec.reversedById === "string" ? [`已被改判:${rec.reversedById}`] : []),
            ];
            const basisLine =
              typeof rec.basis === "string" && rec.basis.trim()
                ? `\n    依据: ${rec.basis.trim()}`
                : "";
            return `• ${rec.id}${seenTag}${delivTag} ${headline}\n    ${metaParts.join(" · ")}${basisLine}`;
          }
          if (
            typeof rec.id === "string" &&
            typeof rec.kind === "string" &&
            typeof rec.title === "string" &&
            typeof rec.summary === "string" &&
            Array.isArray(rec.actions)
          ) {
            const acts = (
              rec.actions as Array<{ readonly label?: string; readonly command?: string }>
            )
              .map((a) => `${a.label ?? ""} (${a.command ?? ""})`)
              .join(", ");
            return `• [${rec.kind}] ${rec.title} — ${rec.summary}\n    id: ${rec.id}${acts ? ` · actions: ${acts}` : ""}`;
          }
          if (
            typeof rec.id === "string" &&
            typeof rec.role === "string" &&
            typeof rec.status === "string" &&
            typeof rec.parentSessionId === "string"
          ) {
            const name = typeof rec.name === "string" ? rec.name : rec.id;
            const resumingBadge =
              isAgentQueueInfoLike(rec.queue) && rec.queue.resuming === true
                ? ", resuming"
                : "";
            const header = `• ${rec.id} - ${name} (${rec.role}) [${rec.status}${resumingBadge}]`;
            if (isAgentQueueInfoLike(rec.queue)) {
              return [header, ...formatAgentQueueLines(rec.queue, "    ")].join("\n");
            }
            return header;
          }
          if (typeof rec.id === "string") {
            const allowedBadge =
              rec.allowed === false ? " [restricted]" : "";
            const desc =
              typeof rec.description === "string"
                ? ` - ${rec.description}`
                : typeof rec.name === "string"
                  ? ` - ${rec.name}`
                  : typeof rec.status === "string"
                    ? ` [${rec.status}]`
                    : "";
            const meta =
              rec.metadata && typeof rec.metadata === "object"
                ? (rec.metadata as Record<string, unknown>)
                : undefined;
            const rawSources = Array.isArray(meta?.sources)
              ? meta.sources
              : meta?.source
                ? [meta.source]
                : [];
            const boundLabels = rawSources
              .map((s) =>
                s && typeof s === "object" && typeof (s as Record<string, unknown>).label === "string"
                  ? String((s as Record<string, unknown>).label)
                  : "",
              )
              .filter(Boolean);
            const boundSuffix =
              boundLabels.length > 0 ? ` (${boundLabels.join(", ")})` : "";
            const noteObj =
              rec.note &&
              typeof rec.note === "object" &&
              typeof (rec.note as Record<string, unknown>).text === "string"
                ? (rec.note as { readonly text: string; readonly author?: string })
                : undefined;
            const noteSuffix = noteObj
              ? ` · note(${noteObj.author ?? "user"}): ${noteObj.text.replace(/\s+/g, " ").slice(0, 60)}`
              : "";
            const keySuffix =
              rec.apiKeyNotPersisted === true
                ? " · API key not saved: kept in memory only, lost when Mira restarts"
                : "";
            const line = `• ${rec.id}${allowedBadge}${desc}${boundSuffix}${noteSuffix}${keySuffix}`;
            if (isSessionAgentQueueLike(rec.agentQueue)) {
              return [line, ...formatSessionAgentQueueLines(rec.agentQueue, "    ")].join("\n");
            }
            return line;
          }
          if (typeof rec.name === "string") {
            const tags: string[] = [];
            if (typeof rec.sourceLabel === "string") {
              tags.push(rec.sourceLabel);
            } else if (typeof rec.source === "string") {
              tags.push(rec.source);
            }
            if (typeof rec.enabled === "boolean") {
              tags.push(rec.enabled ? "enabled" : "disabled");
            }
            if (rec.recommended === true) {
              tags.push("recommended");
            }
            if (rec.trustState === "untrusted") {
              tags.push("untrusted");
            }
            const tagSuffix = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
            const desc =
              typeof rec.description === "string" && rec.description.length > 0
                ? ` - ${rec.description}`
                : typeof rec.command === "string"
                  ? ` - ${rec.command}`
                  : typeof rec.url === "string"
                    ? ` - ${rec.url}`
                    : "";
            return `• ${rec.name}${tagSuffix}${desc}`;
          }
        }
        return `• ${JSON.stringify(item)}`;
      })
      .join("\n");
  }
  if (typeof result === "object" && result !== null && !Array.isArray(result)) {
    const rec = result as Record<string, unknown>;
    // github.preflight: pre-rendered, credential-free text report.
    // model.provider.catalog
    if (
      Array.isArray(rec.items) &&
      rec.items.length > 0 &&
      rec.items.every(
        (it) =>
          typeof it === "object" &&
          it !== null &&
          typeof (it as Record<string, unknown>).key === "string" &&
          typeof (it as Record<string, unknown>).providerId === "string" &&
          typeof (it as Record<string, unknown>).source === "string",
      )
    ) {
      const items = rec.items as Array<{
        readonly key: string;
        readonly label?: string;
        readonly source: string;
        readonly runtimeLabel?: string;
        readonly runtimeId?: string;
        readonly accountSignIn?: boolean;
        readonly requiresApiKey?: boolean;
        readonly added?: boolean;
      }>;
      return items
        .map((it) => {
          const tags: string[] = [];
          if (it.source === "runtime") {
            tags.push(`runtime:${it.runtimeLabel ?? it.runtimeId ?? "builtin"}`);
          } else {
            tags.push(it.source);
          }
          if (it.accountSignIn) {
            tags.push("account-sign-in");
          } else if (it.requiresApiKey) {
            tags.push("api-key");
          }
          tags.push(it.added ? "added" : "not-added");
          return `• ${it.key} - ${it.label ?? it.key} [${tags.join(", ")}]`;
        })
        .join("\n");
    }
    // unattended.reverse result
    if (
      typeof rec.reversed === "boolean" &&
      typeof rec.status === "string" &&
      rec.reversal &&
      typeof rec.reversal === "object"
    ) {
      const rev = rec.reversal as { id?: string; choice?: string };
      const orig = rec.original as { id?: string } | undefined;
      const deliveredText =
        rec.delivered === true
          ? `已送达会话 ${String(rec.deliveredSessionId ?? "")}${rec.createdHandoffSession === true ? "（已新建续跑会话）" : ""}`
          : `未送达（${String(rec.deliveryError ?? "请稍后重试送达")}）`;
      return `${rec.status === "withdrawn" ? "已撤回" : "已改判"} ${String(orig?.id ?? "")} → 新记录 ${String(rev.id ?? "")}（${String(rev.choice ?? "")}）· ${deliveredText}`;
    }
    // unattended.redeliver result
    if (
      typeof rec.id === "string" &&
      typeof rec.delivered === "boolean" &&
      rec.entry &&
      typeof rec.entry === "object" &&
      "delivery" in (rec.entry as Record<string, unknown>)
    ) {
      return rec.delivered
        ? `改判 ${rec.id} 已重新送达会话 ${String(rec.sessionId ?? "")}`
        : `改判 ${rec.id} 重新送达失败：${String(rec.error ?? "未知错误")}`;
    }
    // unattended.seen result
    if (
      typeof rec.updatedCount === "number" &&
      Array.isArray(rec.updatedIds)
    ) {
      return rec.updatedCount > 0
        ? `已将 ${rec.updatedCount} 条代决标记为已看过（${(rec.updatedIds as string[]).join(", ")}）`
        : "没有需要标记的未看代决";
    }
    // autopilot.switch-driver result
    if (isAutopilotSwitchDriverResultLike(rec)) {
      return formatAutopilotSwitchDriverResult(rec);
    }
    // autopilot.next superseded single-project result
    if (isAutopilotNextSingleLike(rec)) {
      return formatAutopilotSupersededLine(
        String(rec.cwd),
        rec.superseded as { driver?: { id?: string; label?: string }; driverEpoch?: number },
      );
    }
    // autopilot.next multi-project result
    if (isAutopilotNextMultiLike(rec)) {
      const projects = rec.projects as Array<Record<string, unknown>>;
      const active = Number(rec.active ?? 0);
      const lines = [`autopilot.next (active ${active}, timedOut ${String(rec.timedOut)})`];
      for (const proj of projects) {
        if (!proj || typeof proj !== "object") continue;
        const cwd = String(proj.cwd ?? "?");
        if (isAutopilotDriverSupersededLike(proj.superseded)) {
          lines.push(
            `  • ${formatAutopilotSupersededLine(
              cwd,
              proj.superseded as { driver?: { id?: string; label?: string }; driverEpoch?: number },
            )}`,
          );
        } else {
          const evCount = Array.isArray(proj.events) ? proj.events.length : 0;
          const cursorPart = typeof proj.cursor === "number" ? `cursor ${proj.cursor}` : "cursor ?";
          lines.push(`  • ${cwd} (${evCount} events, ${cursorPart})`);
        }
      }
      return lines.join("\n");
    }
    // project.policy.get: pre-rendered summary in the UI language.
    if (
      typeof rec.text === "string" &&
      typeof rec.cwd === "string" &&
      Array.isArray(rec.items)
    ) {
      return rec.text;
    }
    if (
      typeof rec.report === "string" &&
      Array.isArray(rec.items) &&
      typeof rec.credentialKind === "string"
    ) {
      return rec.report;
    }
    // config.doctor.fix: dry-run plan or applied migration report.
    if (
      typeof rec.ok === "boolean" &&
      typeof rec.dryRun === "boolean" &&
      typeof rec.actionCount === "number" &&
      Array.isArray(rec.files) &&
      Array.isArray(rec.backups) &&
      Array.isArray(rec.remainingIssues)
    ) {
      return formatConfigDoctorFixResult(rec);
    }
    // config.doctor: grouped health check across layers.
    if (
      typeof rec.ok === "boolean" &&
      Array.isArray(rec.checkedFiles) &&
      Array.isArray(rec.issues)
    ) {
      return formatConfigDoctorResult(rec);
    }
    // storage.* readable outputs
    if (isStorageOverviewLike(rec)) {
      return formatStorageOverview(rec);
    }
    if (isUsageOverviewLike(rec)) {
      return formatUsageOverview(rec);
    }
    if (isStoragePreviewLike(rec)) {
      return formatStoragePreview(rec);
    }
    if (isStorageRunLike(rec)) {
      return formatStorageRun(rec);
    }
    if (isStorageHistoryLike(rec)) {
      return formatStorageHistory(rec);
    }
    if (isStoragePolicyLike(rec)) {
      return formatStoragePolicy(rec);
    }
    // session.clean: per-group classification (dry run) or archive summary.
    if (
      typeof rec.cleanedCount === "number" &&
      Array.isArray(rec.sessionIds) &&
      typeof rec.mode === "string"
    ) {
      return formatCleanResult(rec);
    }
    // session.unarchiveMany
    if (
      typeof rec.restoredCount === "number" &&
      typeof rec.failedCount === "number" &&
      Array.isArray(rec.restored) &&
      Array.isArray(rec.failed)
    ) {
      const lines = [
        `Restored ${rec.restoredCount} session(s)${rec.failedCount ? `, ${rec.failedCount} failed` : ""}`,
      ];
      for (const id of rec.restored as unknown[]) lines.push(`  ✓ ${String(id)}`);
      for (const f of rec.failed as Array<{ sessionId?: string; error?: string }>) {
        lines.push(`  ✗ ${f.sessionId ?? "?"}: ${f.error ?? "failed"}`);
      }
      return lines.join("\n");
    }
    if (
      Array.isArray(rec.files) &&
      Array.isArray(rec.skipped) &&
      Array.isArray(rec.skillSources) &&
      typeof rec.totalChars === "number"
    ) {
      const files = rec.files as Array<{
        readonly path?: string;
        readonly layer?: string;
        readonly sourceLabel?: string;
        readonly chars?: number;
      }>;
      const skipped = rec.skipped as Array<{
        readonly path?: string;
        readonly reason?: string;
        readonly detail?: string;
      }>;
      const skillSources = rec.skillSources as Array<{
        readonly sourceLabel?: string;
        readonly count?: number;
        readonly enabledCount?: number;
      }>;
      const lines: string[] = [];
      lines.push(
        `Context files (${files.length}, ${rec.totalChars} chars):`,
      );
      if (files.length === 0) {
        lines.push("  (none)");
      } else {
        for (const f of files) {
          lines.push(
            `  • [${f.layer ?? "context"}] ${f.path ?? ""} (${f.chars ?? 0} chars${f.sourceLabel ? `, ${f.sourceLabel}` : ""})`,
          );
        }
      }
      if (skipped.length > 0) {
        lines.push(`Skipped / deduplicated (${skipped.length}):`);
        for (const s of skipped) {
          lines.push(
            `  • ${s.path ?? ""} [${s.reason ?? "skipped"}]${s.detail ? ` - ${s.detail}` : ""}`,
          );
        }
      }
      if (skillSources.length > 0) {
        lines.push(`Skill sources (${skillSources.length}):`);
        for (const ss of skillSources) {
          lines.push(
            `  • ${ss.sourceLabel ?? "skills"}: ${ss.enabledCount ?? 0}/${ss.count ?? 0} enabled`,
          );
        }
      }
      return lines.join("\n");
    }
    if (
      typeof rec.sessionId === "string" &&
      typeof rec.enabled === "boolean" &&
      Array.isArray(rec.items)
    ) {
      if (!rec.enabled) {
        return "(status line disabled)";
      }
      const items = rec.items as Array<{
        readonly id?: string;
        readonly text?: string;
        readonly tone?: string;
      }>;
      if (items.length === 0) {
        return rec.sessionId ? "(no status items)" : "(no active session)";
      }
      return items
        .map((it) => {
          const badge =
            it.tone === "danger"
              ? " [!]"
              : it.tone === "warning"
                ? " [~]"
                : "";
          return `${it.text ?? it.id ?? ""}${badge}`;
        })
        .join(" · ");
    }
    if (
      typeof rec.state === "string" &&
      typeof rec.supported === "boolean" &&
      typeof rec.config === "object" &&
      rec.config !== null &&
      "keepRunning" in (rec.config as Record<string, unknown>) &&
      "preventSleep" in (rec.config as Record<string, unknown>)
    ) {
      const cfg = rec.config as {
        keepRunning: boolean;
        preventSleep: boolean;
        graceSeconds: number;
        maxHoldMinutes: number;
      };
      const lines = [
        `state: ${rec.state}${
          rec.state === "grace" && typeof rec.graceRemainingSeconds === "number"
            ? ` (${rec.graceRemainingSeconds}s remaining)`
            : ""
        }${
          rec.state !== "idle" && typeof rec.heldSeconds === "number"
            ? ` · held ${rec.heldSeconds}s`
            : ""
        }`,
        `keepRunning: ${cfg.keepRunning ? "on" : "off"}`,
        `preventSleep: ${cfg.preventSleep ? "on" : "off"}`,
        `graceSeconds: ${cfg.graceSeconds}s`,
        `maxHoldMinutes: ${cfg.maxHoldMinutes}m`,
        `supported: ${rec.supported ? "yes" : `no (${String(rec.unsupportedReason ?? "unsupported")})`}`,
      ];
      return lines.join("\n");
    }
    if (
      typeof rec.supported === "boolean" &&
      typeof rec.installed === "boolean" &&
      typeof rec.config === "object" &&
      rec.config !== null &&
      "enabled" in (rec.config as Record<string, unknown>) &&
      "minimized" in (rec.config as Record<string, unknown>)
    ) {
      const cfg = rec.config as { enabled: boolean; minimized: boolean };
      const lines = [
        `enabled: ${cfg.enabled ? "on" : "off"}`,
        `minimized: ${cfg.minimized ? "on" : "off"}`,
        `installed: ${rec.installed ? "yes" : "no"}`,
        `supported: ${rec.supported ? "yes" : `no (${String(rec.unsupportedReason ?? "unsupported")})`}`,
        ...(typeof rec.manifestPath === "string"
          ? [`manifestPath: ${rec.manifestPath}`]
          : []),
        ...(typeof rec.targetPath === "string"
          ? [`targetPath: ${rec.targetPath}`]
          : []),
      ];
      return lines.join("\n");
    }
    if (
      typeof rec.supported === "boolean" &&
      typeof rec.installed === "boolean" &&
      typeof rec.running === "boolean" &&
      typeof rec.mode === "string" &&
      typeof rec.version === "string" &&
      typeof rec.logPath === "string"
    ) {
      const pidText = typeof rec.pid === "number" ? ` (PID ${rec.pid})` : "";
      const pendingText = rec.pendingRestart === true ? " [pending idle handoff]" : "";
      const lines = [
        `running: ${rec.running ? `yes${pidText}` : "no"}${pendingText}`,
        `mode: ${rec.mode}`,
        `installed: ${rec.installed ? "yes" : "no"}`,
        `supported: ${rec.supported ? "yes" : "no"}`,
        `version: ${rec.version}`,
        `startedAt: ${typeof rec.startedAt === "string" ? rec.startedAt : "-"}`,
        `logPath: ${rec.logPath}`,
      ];
      return lines.join("\n");
    }
    if (
      typeof rec.pairUri === "string" &&
      typeof rec.qrTerminal === "string" &&
      typeof rec.code === "string" &&
      typeof rec.expiresAt === "number"
    ) {
      const expIso = new Date(rec.expiresAt).toISOString();
      return [
        "Scan this QR code in Mira for iOS (valid for 10 minutes, single use):",
        "",
        rec.qrTerminal,
        "",
        `URI:         ${rec.pairUri}`,
        `Host:        ${String(rec.host ?? "")}:${String(rec.port ?? "")}`,
        `Code:        ${rec.code}`,
        `Fingerprint: ${String(rec.fingerprint ?? "")}`,
        `Expires:     ${expIso}`,
      ].join("\n");
    }
    if (
      typeof rec.enabled === "boolean" &&
      typeof rec.listening === "boolean" &&
      typeof rec.configuredBind === "string" &&
      typeof rec.fingerprint === "string" &&
      "connectedDevices" in rec
    ) {
      const listenAddr =
        rec.listening && rec.listeningHost && rec.listeningPort
          ? `${String(rec.listeningHost)}:${String(rec.listeningPort)}`
          : "not listening";
      const lines = [
        `enabled: ${rec.enabled ? "yes" : "no"}`,
        `listening: ${rec.listening ? `yes (${listenAddr})` : "no"}`,
        `bind: ${rec.configuredBind}${rec.resolvedBind ? ` -> ${String(rec.resolvedBind)}` : ""}`,
        `port: ${String(rec.port)}`,
        `scopes: ${String(rec.scopes)}`,
        `tailscaleIp: ${rec.tailscaleIp ? String(rec.tailscaleIp) : "(not detected)"}`,
        `connectedDevices: ${String(rec.connectedDevices)}`,
        `fingerprint: ${rec.fingerprint}`,
      ];
      if (typeof rec.lastError === "string" && rec.lastError) {
        lines.push(`error: ${rec.lastError}`);
      }
      return lines.join("\n");
    }
    if (
      typeof rec.restarting === "boolean" &&
      typeof rec.mode === "string" &&
      typeof rec.waitedForIdle === "boolean" &&
      "previousPid" in rec
    ) {
      const prev =
        typeof rec.previousPid === "number" ? `PID ${rec.previousPid}` : "stopped";
      const next =
        typeof rec.pid === "number" ? ` -> PID ${rec.pid}` : " (restarting)";
      const idleNote = rec.waitedForIdle ? " after waiting for idle" : "";
      return `Restarted Mira Core (${rec.mode}): ${prev}${next}${idleNote}`;
    }
    if (
      typeof rec.upgrading === "boolean" &&
      typeof rec.to === "string" &&
      typeof rec.toVersion === "string"
    ) {
      const fromText = typeof rec.from === "string" ? rec.from : "unmanaged";
      const pidNote = typeof rec.pid === "number" ? ` (PID ${rec.pid})` : "";
      const idleNote = rec.waitedForIdle ? " [waited for idle]" : "";
      return `Upgraded Mira Core: ${fromText} -> ${rec.to} (v${rec.toVersion})${pidNote}${idleNote}`;
    }
    if (
      typeof rec.rollingBack === "boolean" &&
      typeof rec.to === "string" &&
      typeof rec.toVersion === "string"
    ) {
      const fromText = typeof rec.from === "string" ? rec.from : "unknown";
      const pidNote = typeof rec.pid === "number" ? ` (PID ${rec.pid})` : "";
      return `Rolled back Mira Core: ${fromText} -> ${rec.to} (v${rec.toVersion})${pidNote}`;
    }
    if (
      "current" in rec &&
      "previous" in rec &&
      Array.isArray(rec.versions)
    ) {
      const list = rec.versions as Array<{
        readonly id?: string;
        readonly version?: string;
        readonly current?: boolean;
        readonly previous?: boolean;
        readonly installedAt?: string;
      }>;
      if (list.length === 0) {
        return "No versioned Core releases installed yet.";
      }
      const lines = list.map((v) => {
        const tags: string[] = [];
        if (v.current) tags.push("current");
        if (v.previous) tags.push("previous");
        const badge = tags.length > 0 ? ` [${tags.join(", ")}]` : "";
        return `• ${v.id ?? v.version}${badge} — installed ${v.installedAt ?? "-"}`;
      });
      if (rec.pendingUpgrade && typeof rec.pendingUpgrade === "object") {
        const p = rec.pendingUpgrade as { to?: string; deadline?: string };
        lines.push(`pending confirmation: ${p.to ?? ""} (until ${p.deadline ?? ""})`);
      }
      return lines.join("\n");
    }
    if (
      typeof rec.effectiveProvider === "string" &&
      typeof rec.keylessEnabled === "boolean" &&
      Array.isArray(rec.providers)
    ) {
      const providers = rec.providers as Array<{
        readonly id?: string;
        readonly label?: string;
        readonly status?: string;
        readonly authMode?: string;
        readonly credentialSource?: string;
        readonly secretKey?: string;
        readonly verticalOnly?: boolean;
      }>;
      const lines = [
        `Web search: provider=${rec.effectiveProvider} · keyless=${rec.keylessEnabled ? "on" : "off"} · timeout=${String(rec.timeoutSec ?? 45)}s`,
      ];
      for (const p of providers) {
        const mode = p.credentialSource ? ` (${p.credentialSource})` : "";
        const scopeTag = p.verticalOnly ? " [vertical]" : "";
        const hint =
          p.status === "missing_key" && p.secretKey
            ? ` — mira tools search set-key ${p.id} <key>`
            : "";
        lines.push(
          `  • ${p.label ?? p.id} [${p.id}]: ${p.status ?? "unknown"}${mode}${scopeTag}${hint}`,
        );
      }
      return lines.join("\n");
    }
    if (
      typeof rec.channelId === "string" &&
      (rec.mode === "code" || rec.mode === "qr")
    ) {
      if (rec.mode === "code") {
        return [
          `Channel: ${rec.channelId} (code binding, valid for 10 minutes)`,
          `Send in private chat: ${String(rec.command ?? `/start ${String(rec.code ?? "")}`)}`,
          ...(typeof rec.groupCommand === "string" && rec.groupCommand
            ? [`Send in group: ${rec.groupCommand}`]
            : []),
        ].join("\n");
      }
      const lines = [
        `Channel: ${rec.channelId} (QR binding · ${String(rec.qrStatus ?? "waiting")})`,
      ];
      if (typeof rec.qrTerminal === "string" && rec.qrTerminal.trim()) {
        lines.push("", rec.qrTerminal);
      }
      if (typeof rec.hint === "string" && rec.hint.trim()) {
        lines.push("", rec.hint);
      }
      return lines.join("\n");
    }
    if (
      typeof rec.ok === "boolean" &&
      typeof rec.text === "string" &&
      ("result" in rec || "error" in rec)
    ) {
      if (!rec.ok) {
        return `Error: ${String(rec.error ?? rec.text)}`;
      }
      const resObj =
        rec.result && typeof rec.result === "object"
          ? (rec.result as {
              readonly providerLabel?: string;
              readonly query?: string;
              readonly sources?: readonly unknown[];
            })
          : undefined;
      if (resObj) {
        const count = Array.isArray(resObj.sources) ? resObj.sources.length : 0;
        return `Web Search: ${resObj.providerLabel ?? "Web"} (${count} sources)\nQuery: ${resObj.query ?? ""}\n\n${rec.text}`;
      }
      return rec.text;
    }
    if (
      typeof rec.sessionId === "string" &&
      typeof rec.total === "number" &&
      Array.isArray(rec.events)
    ) {
      const events = rec.events as Array<{
        readonly at?: number;
        readonly kind?: string;
        readonly from?: string;
        readonly to?: string;
        readonly summary?: string;
        readonly ref?: string;
      }>;
      if (events.length === 0) {
        return rec.sessionId
          ? `(no timeline events for session ${rec.sessionId})`
          : "(no active session)";
      }
      return events
        .map((ev) => {
          const ts =
            typeof ev.at === "number" && Number.isFinite(ev.at)
              ? new Date(ev.at).toISOString()
              : "-";
          const route = ev.to ? `${ev.from ?? ""} -> ${ev.to}` : String(ev.from ?? "");
          const refPart = ev.ref ? ` (${ev.ref})` : "";
          return `[${ts}] ${ev.kind ?? "event"} ${route}  ${ev.summary ?? ""}${refPart}`;
        })
        .join("\n");
    }
    if (
      (rec.recommendation === "solo" ||
        rec.recommendation === "solo+verify" ||
        rec.recommendation === "slices") &&
      typeof rec.reason === "string" &&
      typeof rec.hintLine === "string" &&
      typeof rec.signals === "object" &&
      rec.signals !== null
    ) {
      const sig = rec.signals as {
        readonly issueNumber?: number;
        readonly topLevelDirs?: readonly string[];
      };
      const dirs = Array.isArray(sig.topLevelDirs) ? sig.topLevelDirs : [];
      return [
        `recommendation: ${rec.recommendation}${typeof sig.issueNumber === "number" ? ` (issue #${sig.issueNumber})` : ""}`,
        `reason: ${rec.reason}`,
        `topLevelDirs: ${dirs.length > 0 ? dirs.join(", ") : "(none)"}`,
        `hintLine: ${rec.hintLine}`,
      ].join("\n");
    }
    if (
      typeof rec.sessionId === "string" &&
      typeof rec.state === "string" &&
      typeof rec.planPath === "string" &&
      typeof rec.hasPlan === "boolean"
    ) {
      const lines = [
        `Session: ${rec.sessionId}`,
        `Plan state: ${rec.state}`,
        `Plan file: ${rec.planPath}`,
      ];
      if (typeof rec.approvedPermissionMode === "string") {
        lines.push(`Approved permission: ${rec.approvedPermissionMode}`);
      }
      if (typeof rec.content === "string" && rec.content.trim().length > 0) {
        lines.push("", rec.content.trimEnd());
      } else {
        lines.push("", "(no plan written yet)");
      }
      return lines.join("\n");
    }
    if (
      typeof rec.sessionId === "string" &&
      ("note" in rec || "cleared" in rec)
    ) {
      if (typeof rec.cleared === "boolean") {
        return rec.cleared
          ? `Cleared note on session ${rec.sessionId}.`
          : `Session ${rec.sessionId} has no note to clear.`;
      }
      if (rec.note === null) {
        return `Session ${rec.sessionId} has no note.`;
      }
      if (rec.note && typeof rec.note === "object") {
        const note = rec.note as {
          readonly text?: string;
          readonly author?: string;
          readonly updatedAt?: number;
        };
        const when =
          typeof note.updatedAt === "number"
            ? new Date(note.updatedAt).toISOString()
            : "";
        const prefix =
          rec.updated === false && rec.reason === "user_note_exists"
            ? "[skipped: existing user note preserved] "
            : "";
        return `${prefix}[${note.author ?? "user"}${when ? ` · ${when}` : ""}] ${note.text ?? ""}`;
      }
    }
    if (isAutopilotStatusLike(rec)) {
      return formatAutopilotStatusLines(rec, "  ").join("\n");
    }
    if (
      typeof rec.id === "string" &&
      typeof rec.role === "string" &&
      typeof rec.status === "string" &&
      typeof rec.parentSessionId === "string" &&
      isAgentQueueInfoLike(rec.queue)
    ) {
      const name = typeof rec.name === "string" ? rec.name : rec.id;
      const resumingBadge = rec.queue.resuming === true ? ", resuming" : "";
      const lines = [
        `${rec.id} - ${name} (${rec.role}) [${rec.status}${resumingBadge}]`,
        ...formatAgentQueueLines(rec.queue, "  "),
      ];
      return lines.join("\n");
    }
    if (
      typeof rec.sessionId === "string" &&
      typeof rec.status === "string" &&
      typeof rec.activity === "object" &&
      rec.activity !== null &&
      isSessionAgentQueueLike(rec.agentQueue)
    ) {
      const act = rec.activity as { readonly state?: string };
      const lines = [
        `Session: ${rec.sessionId} [${rec.status}${act.state ? ` · ${act.state}` : ""}]`,
        ...formatSessionAgentQueueLines(rec.agentQueue, "  "),
      ];
      return lines.join("\n");
    }
    if (
      typeof rec.enabled === "boolean" &&
      typeof rec.limit === "number" &&
      Array.isArray(rec.holders) &&
      Array.isArray(rec.waiting)
    ) {
      const holders = rec.holders as Array<{
        readonly sessionId?: string;
        readonly sessionTitle?: string;
        readonly projectName?: string;
        readonly command?: string;
        readonly since?: number;
        readonly pid?: number;
      }>;
      const waiting = rec.waiting as Array<{
        readonly sessionId?: string;
        readonly command?: string;
        readonly wait?: {
          readonly since?: number;
          readonly ahead?: number;
        };
      }>;
      const now = Date.now();
      const fmtElapsed = (since?: number): string => {
        if (typeof since !== "number" || !Number.isFinite(since)) return "";
        const sec = Math.max(0, Math.floor((now - since) / 1000));
        if (sec < 60) return `${sec}s`;
        const min = Math.floor(sec / 60);
        const rem = sec % 60;
        return rem > 0 ? `${min}m${rem}s` : `${min}m`;
      };
      const lines = [
        `Heavy tasks: ${rec.enabled ? "enabled" : "disabled"} · slots ${holders.length}/${rec.limit} · waiting ${waiting.length}`,
      ];
      if (holders.length > 0) {
        lines.push("Active:");
        for (const h of holders) {
          const meta = [
            h.projectName,
            h.sessionTitle || h.sessionId,
            typeof h.pid === "number" ? `pid ${h.pid}` : undefined,
            fmtElapsed(h.since),
          ].filter(Boolean);
          lines.push(
            `  • ${h.command ?? "(command)"}${meta.length > 0 ? ` [${meta.join(" · ")}]` : ""}`,
          );
        }
      }
      if (waiting.length > 0) {
        lines.push("Waiting:");
        for (const w of waiting) {
          const ahead =
            typeof w.wait?.ahead === "number" ? `#${w.wait.ahead + 1}` : undefined;
          const meta = [ahead, w.sessionId, fmtElapsed(w.wait?.since)].filter(Boolean);
          lines.push(
            `  • ${w.command ?? "(command)"}${meta.length > 0 ? ` [${meta.join(" · ")}]` : ""}`,
          );
        }
      }
      return lines.join("\n");
    }
    if (
      typeof rec.id === "string" &&
      typeof rec.status === "string" &&
      isSessionAgentQueueLike(rec.agentQueue)
    ) {
      const title = typeof rec.title === "string" && rec.title ? ` - ${rec.title}` : "";
      const lines = [
        `${rec.id}${title} [${rec.status}]`,
        ...formatSessionAgentQueueLines(rec.agentQueue, "  "),
      ];
      return lines.join("\n");
    }
  }
  return JSON.stringify(result, null, 2);
}

function matchDomainCommand(
  domainCmds: readonly CommandMetadata[],
  restArgs: readonly string[],
): { cmd: CommandMetadata; consumed: number } | undefined {
  return (
    matchAction(domainCmds, restArgs, (word) => word) ??
    // `resume-all` and `resumeall` also find `resumeAll`; an exact spelling always wins.
    matchAction(domainCmds, restArgs, (word) => word.replaceAll("-", "").toLowerCase())
  );
}

function matchAction(
  domainCmds: readonly CommandMetadata[],
  restArgs: readonly string[],
  normalize: (word: string) => string,
): { cmd: CommandMetadata; consumed: number } | undefined {
  let best: { cmd: CommandMetadata; consumed: number; score: number } | undefined;

  for (const cmd of domainCmds) {
    const candidates = [cmd.action, ...(cmd.aliases ?? [])];
    for (const candidate of candidates) {
      const parts = candidate.split(".");
      // 1. Space-separated form (e.g. `mira model provider add`)
      if (parts.length <= restArgs.length) {
        let matches = true;
        for (let i = 0; i < parts.length; i++) {
          if (normalize(restArgs[i]!) !== normalize(parts[i]!)) {
            matches = false;
            break;
          }
        }
        if (matches && (!best || parts.length > best.score)) {
          best = { cmd, consumed: parts.length, score: parts.length };
        }
      }
      // 2. Dot-separated alias form (e.g. `mira model provider.add`)
      if (parts.length > 1 && normalize(restArgs[0] ?? "") === normalize(candidate)) {
        if (!best || parts.length > best.score) {
          best = { cmd, consumed: 1, score: parts.length };
        }
      }
    }
  }
  return best ? { cmd: best.cmd, consumed: best.consumed } : undefined;
}

async function probeHttpHealth(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/health`, {
      signal: AbortSignal.timeout(1200),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const RIGOR_LOWER_REQUIRES_RUNNING_CORE_MSG =
  "Error: 发起严谨度下调审批需要运行中的 Mira Core（当前为离线 CLI 模式，无法展示审批卡片）。请先启动 Mira 应用或运行 `mira serve` 后重试。";

const SESSION_REQUIRES_RUNNING_CORE_MSG =
  "Error: 查询或操作 Mira 会话需要连接运行中的 Mira Core，默认禁止离线回退直读 state.sqlite。请先启动 Mira 应用或运行 `mira serve` 后重试（如确需离线排查，可显式设置 MIRA_ALLOW_HEADLESS_SESSION_FALLBACK=1）。";

function isRigorLowerInvocation(argv: readonly string[]): boolean {
  if (argv[0] !== "team") return false;
  if (argv.includes("--help") || argv.includes("-h")) return false;
  const second = argv[1];
  const third = argv[2];
  return (
    second === "rigor.lower" ||
    second === "rigor.lower.request" ||
    (second === "rigor" && third === "lower")
  );
}

function isSessionInvocation(argv: readonly string[]): boolean {
  if (argv[0] !== "session") return false;
  if (argv.length <= 1) return false;
  if (argv[1] === "help") return false;
  if (argv.includes("--help") || argv.includes("-h")) return false;
  return true;
}

async function waitForRestartedCorePid(
  runFilePath: string,
  previousPid: number | null,
  timeoutMs = 15_000,
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const info = await readCoreRunFile(runFilePath);
    if (
      info &&
      (previousPid === null || info.pid !== previousPid) &&
      (await probeHttpHealth(info.url))
    ) {
      return info.pid;
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  return null;
}

const AUTOPILOT_NEXT_INDEFINITE_SLICE_MS = 300_000;
const AUTOPILOT_NEXT_RECONNECT_MAX_ATTEMPTS = 5;
const AUTOPILOT_NEXT_RECONNECT_DELAY_MS = 2_000;

function isTransientAutopilotNextError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return (
    msg.includes("Connection closed before response arrived") ||
    msg.includes('RPC call "autopilot.next" timed out')
  );
}

/**
 * Keeps `mira autopilot next --timeoutMs 0` waiting across server RPC slices and
 * transient daemon reconnects so external AI drivers are only woken when a real
 * matching event arrives or autopilot stops.
 */
export async function invokeAutopilotNextIndefinitely(
  initialInvoker: CoreInvoker,
  params: Record<string, unknown>,
  options: {
    readonly reconnect?: () => Promise<CoreInvoker | null>;
    readonly sliceTimeoutMs?: number;
    readonly maxReconnectAttempts?: number;
    readonly reconnectDelayMs?: number;
  } = {},
): Promise<{ readonly result: unknown; readonly invoker: CoreInvoker }> {
  let currentInvoker = initialInvoker;
  const isMulti = Array.isArray(params.cwds) || params.all === true;
  let cursor =
    typeof params.after === "number" &&
    Number.isInteger(params.after) &&
    params.after >= 0
      ? params.after
      : 0;
  const cursors: Record<string, number> = {};
  if (params.cursors && typeof params.cursors === "object" && !Array.isArray(params.cursors)) {
    for (const [key, val] of Object.entries(params.cursors as Record<string, unknown>)) {
      if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
        cursors[key] = val;
      }
    }
  }
  const sliceTimeoutMs = Math.max(
    50,
    Math.floor(options.sliceTimeoutMs ?? AUTOPILOT_NEXT_INDEFINITE_SLICE_MS),
  );
  const maxReconnectAttempts = Math.max(
    0,
    Math.floor(options.maxReconnectAttempts ?? AUTOPILOT_NEXT_RECONNECT_MAX_ATTEMPTS),
  );
  const reconnectDelayMs = Math.max(
    0,
    Math.floor(options.reconnectDelayMs ?? AUTOPILOT_NEXT_RECONNECT_DELAY_MS),
  );
  let reconnectAttempts = 0;

  for (;;) {
    try {
      const reqParams = isMulti
        ? { ...params, cursors: { ...cursors }, timeoutMs: sliceTimeoutMs }
        : { ...params, after: cursor, timeoutMs: sliceTimeoutMs };
      const res = await currentInvoker.call("autopilot.next", reqParams);
      reconnectAttempts = 0;
      if (!res || typeof res !== "object") {
        return { result: res, invoker: currentInvoker };
      }
      if (isMulti) {
        const multi = res as {
          readonly projects?: unknown;
          readonly cursors?: unknown;
          readonly timedOut?: unknown;
          readonly active?: unknown;
        };
        if (multi.cursors && typeof multi.cursors === "object" && !Array.isArray(multi.cursors)) {
          for (const [key, val] of Object.entries(multi.cursors as Record<string, unknown>)) {
            if (typeof val === "number" && Number.isInteger(val) && val >= 0) {
              const prev = cursors[key] ?? 0;
              if (val > prev) cursors[key] = val;
            }
          }
        }
        const projects = Array.isArray(multi.projects)
          ? (multi.projects as Array<Record<string, unknown>>)
          : [];
        const hasAnyEvent = projects.some(
          (p) => p && typeof p === "object" && Array.isArray(p.events) && p.events.length > 0,
        );
        const hasSuperseded = projects.some(
          (p) => p && typeof p === "object" && Boolean(p.superseded),
        );
        const noActive = multi.active === 0;
        if (multi.timedOut !== true || hasAnyEvent || hasSuperseded || noActive) {
          return { result: res, invoker: currentInvoker };
        }
      } else {
        const rec = res as {
          readonly cursor?: unknown;
          readonly events?: unknown;
          readonly timedOut?: unknown;
          readonly superseded?: unknown;
          readonly status?: { readonly enabled?: unknown };
        };
        if (
          typeof rec.cursor === "number" &&
          Number.isInteger(rec.cursor) &&
          rec.cursor > cursor
        ) {
          cursor = rec.cursor;
        }
        const hasEvents = Array.isArray(rec.events) && rec.events.length > 0;
        const isSuperseded = Boolean(rec.superseded);
        const stillEnabled = rec.status?.enabled === true;
        if (rec.timedOut !== true || hasEvents || isSuperseded || !stillEnabled) {
          return { result: res, invoker: currentInvoker };
        }
      }
    } catch (err) {
      if (!options.reconnect || !isTransientAutopilotNextError(err)) {
        throw err;
      }
      reconnectAttempts += 1;
      if (reconnectAttempts > maxReconnectAttempts) {
        throw err;
      }
      await currentInvoker.close().catch(() => {});
      let reconnected: CoreInvoker | null = null;
      while (!reconnected) {
        if (reconnectDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, reconnectDelayMs));
        }
        reconnected = await options.reconnect();
        if (!reconnected) {
          reconnectAttempts += 1;
          if (reconnectAttempts > maxReconnectAttempts) {
            throw err;
          }
        }
      }
      currentInvoker = reconnected;
    }
  }
}

export async function runCli(
  argv: readonly string[],
  options: CliRunOptions,
): Promise<number> {
  const io = options.io ?? defaultIo;
  const runFilePath =
    options.runFilePath ?? process.env.MIRA_RUN_FILE ?? defaultRunFilePath();

  const initialCoreInfo = await readCoreRunFile(runFilePath);
  let invoker = await tryConnectRunningCore(runFilePath, initialCoreInfo);
  const connectedToRunningCore = invoker !== null;
  if (!invoker) {
    if (isRigorLowerInvocation(argv)) {
      io.stderr(RIGOR_LOWER_REQUIRES_RUNNING_CORE_MSG);
      return 1;
    }
    const noHeadlessEnv = process.env.MIRA_NO_HEADLESS_FALLBACK?.trim().toLowerCase();
    const disableHeadless =
      options.noHeadlessFallback === true ||
      noHeadlessEnv === "1" ||
      noHeadlessEnv === "true";
    if (disableHeadless) {
      io.stderr(
        `Failed to connect to running Mira Core (${runFilePath}); headless fallback is disabled.`,
      );
      return 1;
    }
    const allowHeadlessSessionEnv =
      process.env.MIRA_ALLOW_HEADLESS_SESSION_FALLBACK?.trim().toLowerCase();
    const allowHeadlessSession =
      options.allowHeadlessSessionFallback === true ||
      allowHeadlessSessionEnv === "1" ||
      allowHeadlessSessionEnv === "true";
    if (isSessionInvocation(argv) && !allowHeadlessSession) {
      io.stderr(SESSION_REQUIRES_RUNNING_CORE_MSG);
      return 1;
    }
    const core = await options.startHeadlessCore(options.runtime);
    invoker = {
      call: (method, params) => core.dispatch(method, params),
      close: () => core.dispose(),
    };
  }

  try {
    const first = argv[0];
    const bypassCommandsCache =
      !connectedToRunningCore ||
      options.runtime !== undefined ||
      !first ||
      first === "--help" ||
      first === "-h" ||
      first === "help" ||
      first === "commands";

    let usedCachedCommands = false;
    let commands: readonly CommandMetadata[];
    const cachedCommands = bypassCommandsCache
      ? null
      : await readCachedCommands(runFilePath, initialCoreInfo);
    if (cachedCommands) {
      commands = cachedCommands;
      usedCachedCommands = true;
    } else {
      commands = (await invoker.call("commands.list")) as readonly CommandMetadata[];
      if (connectedToRunningCore && options.runtime === undefined) {
        void writeCachedCommands(runFilePath, initialCoreInfo, commands);
      }
    }

    const refreshLiveCommands = async (): Promise<readonly CommandMetadata[]> => {
      const fresh = (await invoker!.call("commands.list")) as readonly CommandMetadata[];
      commands = fresh;
      usedCachedCommands = false;
      if (connectedToRunningCore && options.runtime === undefined) {
        void writeCachedCommands(runFilePath, initialCoreInfo, fresh);
      }
      return fresh;
    };

    if (!first || first === "--help" || first === "-h" || first === "help") {
      io.stdout(formatTopLevelHelp(commands));
      return 0;
    }

    const resolveDomainAndCommand = (
      cmdList: readonly CommandMetadata[],
    ): {
      normalizedArgv: readonly string[];
      rawDomain: string;
      second: string | undefined;
      domain: string;
      domainCmds: readonly CommandMetadata[];
      matched: ReturnType<typeof matchDomainCommand>;
    } => {
      const normalizedArgv =
        first === "open" && cmdList.some((c) => c.id === "deeplink.open")
          ? ["deeplink", "open", ...argv.slice(1)]
          : first === "commands" &&
              (!argv[1] ||
                (argv[1].startsWith("--") &&
                  argv[1] !== "--help" &&
                  argv[1] !== "-h"))
            ? ["commands", "list", ...argv.slice(1)]
            : argv;

      const rawDomain = normalizedArgv[0]!;
      const second = normalizedArgv[1];
      let domain = rawDomain;
      let domainCmds = cmdList.filter((c) => c.domain === domain);
      if (domainCmds.length === 0) {
        const camelDomain = kebabToCamel(rawDomain);
        const camelMatches = cmdList.filter((c) => c.domain === camelDomain);
        if (camelMatches.length > 0) {
          domain = camelDomain;
          domainCmds = camelMatches;
        }
      }
      const matched =
        domainCmds.length > 0 && second && second !== "--help" && second !== "-h"
          ? matchDomainCommand(domainCmds, normalizedArgv.slice(1))
          : undefined;
      return { normalizedArgv, rawDomain, second, domain, domainCmds, matched };
    };

    let resolved = resolveDomainAndCommand(commands);
    // Transparent coherence fallback: if a hot-reloaded external plugin registered new
    // commands or updated flags after `commands-cache.json` was written, refresh once.
    if (
      usedCachedCommands &&
      (resolved.domainCmds.length === 0 ||
        !resolved.second ||
        resolved.second === "--help" ||
        resolved.second === "-h" ||
        !resolved.matched)
    ) {
      await refreshLiveCommands();
      resolved = resolveDomainAndCommand(commands);
    }

    const { normalizedArgv, rawDomain, second, domain, domainCmds } = resolved;
    if (domainCmds.length === 0) {
      io.stderr(`Unknown command domain: "${rawDomain}"`);
      io.stderr(formatTopLevelHelp(commands));
      return 1;
    }

    if (!second || second === "--help" || second === "-h") {
      io.stdout(formatDomainHelp(domain, commands));
      return 0;
    }

    let matched = resolved.matched;
    if (!matched) {
      io.stderr(`Unknown action "${second}" for domain "${domain}"`);
      io.stderr(formatDomainHelp(domain, commands));
      return 1;
    }

    let { cmd, consumed } = matched;
    let parsed: ReturnType<typeof parseCommandArgs>;
    try {
      parsed = parseCommandArgs(cmd, normalizedArgv.slice(1 + consumed));
    } catch (parseErr) {
      if (usedCachedCommands) {
        await refreshLiveCommands();
        resolved = resolveDomainAndCommand(commands);
        matched = resolved.matched;
        if (matched) {
          cmd = matched.cmd;
          consumed = matched.consumed;
          parsed = parseCommandArgs(cmd, resolved.normalizedArgv.slice(1 + consumed));
        } else {
          throw parseErr;
        }
      } else {
        throw parseErr;
      }
    }
    if (parsed.help) {
      io.stdout(formatCommandHelp(cmd));
      return 0;
    }

    if (cmd.id === "team.rigor.lower.request" && !connectedToRunningCore) {
      io.stderr(RIGOR_LOWER_REQUIRES_RUNNING_CORE_MSG);
      return 1;
    }

    const finalParams: Record<string, unknown> = { ...parsed.params };
    const skipShellCwd =
      cmd.id === "autopilot.switch-driver" ||
      (cmd.id === "autopilot.next" &&
        (finalParams.cwds !== undefined || finalParams.all === true));
    if (
      !skipShellCwd &&
      (cmd.id === "context.list" || cmd.cwdFromShell === true) &&
      finalParams.cwd === undefined
    ) {
      if (
        cmd.id === "team.rigor.lower.request" ||
        cmd.id === "team.rigor.get" ||
        cmd.id === "team.rigor.check"
      ) {
        finalParams.shellCwd = process.cwd();
      } else {
        finalParams.cwd = process.cwd();
      }
    }
    if (
      cmd.id === "session.respond" ||
      cmd.id === "session.answer" ||
      cmd.id === "session.abort" ||
      cmd.id === "unattended.reverse" ||
      cmd.id === "unattended.redeliver" ||
      cmd.id === "unattended.seen" ||
      cmd.id === "unattended.log" ||
      cmd.id === "ui.page.action" ||
      cmd.id === "github.merge-gate" ||
      cmd.id === "github.merge-gate.request" ||
      cmd.id === "automation.confirmCommandApproval" ||
      cmd.id === "automation.update" ||
      cmd.id === "automation.enable" ||
      cmd.id === "automation.disable" ||
      cmd.id === "schedule.enable" ||
      cmd.id === "schedule.disable" ||
      cmd.id === "storage.clean" ||
      cmd.id === "storage.confirm" ||
      cmd.id === "storage.policy.set" ||
      cmd.id === "config.set" ||
      cmd.id === "config.unset"
    ) {
      // Calls from an agent's shell carry its session id: `request` raises the approval card in
      // that session; Core refuses user-only approvals (`session.respond` on user-only cards,
      // command-source approvals, delegated decision reversal/seen) from agents. Automation
      // changes only record it in their history.
      const invokerSessionId =
        process.env.MIRA_SESSION_ID?.trim() || process.env.MIRA_AGENT_SESSION_ID?.trim();
      if (invokerSessionId) finalParams.invokerSessionId = invokerSessionId;
    }
    if (
      cmd.id === "session.respond" ||
      cmd.id === "session.answer" ||
      cmd.id === "session.abort"
    ) {
      // Attribution-only TTY signal: always discard any caller-supplied value,
      // and never relax any permission or userOnly check.
      delete finalParams.cliInteractive;
      const isInteractiveTty =
        options.interactive !== undefined
          ? options.interactive
          : Boolean(process.stdin?.isTTY && process.stdout?.isTTY);
      if (
        isInteractiveTty &&
        !finalParams.invokerSessionId &&
        finalParams.driverEpoch === undefined
      ) {
        finalParams.cliInteractive = true;
      }
    }
    if (
      cmd.id === "issue.start" ||
      cmd.id === "github.start" ||
      cmd.id === "github.start-batch"
    ) {
      const invokerSessionId =
        process.env.MIRA_SESSION_ID?.trim() || process.env.MIRA_AGENT_SESSION_ID?.trim();
      if (!invokerSessionId) finalParams.externalCaller = true;
    }
    if (parsed.keyStdin) {
      const readStdin = io.readStdin ?? defaultReadStdin;
      const secret = (await readStdin()).replace(/\r?\n$/, "");
      finalParams.apiKey = secret;
    }
    if (parsed.valueStdin) {
      const readStdin = io.readStdin ?? defaultReadStdin;
      const secret = (await readStdin()).replace(/\r?\n$/, "");
      finalParams.value = secret;
    }

    if (cmd.id === "automation.create" || cmd.id === "automation.update") {
      const rawSource = finalParams.source;
      const explicitSourceId =
        typeof rawSource === "string"
          ? rawSource.trim()
          : rawSource &&
              typeof rawSource === "object" &&
              !Array.isArray(rawSource) &&
              typeof (rawSource as { id?: unknown }).id === "string"
            ? (rawSource as { id: string }).id.trim()
            : undefined;

      let needsCommandApproval = explicitSourceId === "command";
      let approvalSourceConfig: Record<string, unknown> =
        rawSource &&
        typeof rawSource === "object" &&
        !Array.isArray(rawSource) &&
        (rawSource as { config?: unknown }).config &&
        typeof (rawSource as { config?: unknown }).config === "object" &&
        !Array.isArray((rawSource as { config?: unknown }).config)
          ? ((rawSource as { config: Record<string, unknown> }).config)
          : finalParams.sourceConfig &&
              typeof finalParams.sourceConfig === "object" &&
              !Array.isArray(finalParams.sourceConfig)
            ? (finalParams.sourceConfig as Record<string, unknown>)
            : {};
      let approvalCwd =
        typeof finalParams.cwd === "string" && finalParams.cwd.trim().length > 0
          ? finalParams.cwd.trim()
          : finalParams.scope &&
              typeof finalParams.scope === "object" &&
              !Array.isArray(finalParams.scope) &&
              (finalParams.scope as { kind?: unknown }).kind === "project" &&
              typeof (finalParams.scope as { cwd?: unknown }).cwd === "string"
            ? (finalParams.scope as { cwd: string }).cwd
            : undefined;

      if (
        cmd.id === "automation.update" &&
        typeof finalParams.id === "string" &&
        (needsCommandApproval ||
          finalParams.sourceConfig !== undefined ||
          finalParams.cwd !== undefined ||
          finalParams.scope !== undefined)
      ) {
        try {
          const existing = (await invoker.call("automation.get", {
            id: finalParams.id,
          })) as {
            source?: { id?: string; config?: Record<string, unknown> };
            scope?: { kind?: string; cwd?: string };
          };
          if (existing?.source?.id === "command") {
            needsCommandApproval = true;
            if (Object.keys(approvalSourceConfig).length === 0 && existing.source.config) {
              approvalSourceConfig = existing.source.config;
            }
          }
          if (!approvalCwd && existing?.scope?.kind === "project" && existing.scope.cwd) {
            approvalCwd = existing.scope.cwd;
          }
        } catch {
          // Let the actual update call surface not-found errors
        }
      }

      if (needsCommandApproval && finalParams.approvalRequestId === undefined) {
        const approval = (await invoker.call("automation.requestCommandApproval", {
          sourceConfig: approvalSourceConfig,
          ...(approvalCwd ? { cwd: approvalCwd } : {}),
        })) as CommandApprovalCliView;

        io.stderr(
          [
            "",
            'Approving "command" automation source:',
            `  cwd:          ${approval.cwd}`,
            `  script:       ${approval.realPath}`,
            `  args:         ${JSON.stringify(approval.config.args)}`,
            `  sha256:       ${approval.config.sha256}`,
            `  timeoutSec:   ${approval.config.timeoutSec}s`,
            `  allowNetwork: ${approval.config.allowNetwork ? "true" : "false"}`,
            `  request:      ${approval.approvalRequestId}`,
          ].join("\n"),
        );
        const invokerSessionId =
          process.env.MIRA_SESSION_ID?.trim() || process.env.MIRA_AGENT_SESSION_ID?.trim();
        const view = (await invoker.call("automation.confirmCommandApproval", {
          approvalRequestId: approval.approvalRequestId,
          ...(invokerSessionId ? { invokerSessionId } : {}),
        })) as CommandApprovalCliView;
        if (view.status !== "approved") {
          io.stderr(`Error: command source approval was not granted (status: ${view.status}).`);
          return 1;
        }
        finalParams.approvalRequestId = approval.approvalRequestId;
      }
    }

    let result: unknown;
    if (cmd.id === "autopilot.next" && finalParams.timeoutMs === 0) {
      const waited = await invokeAutopilotNextIndefinitely(invoker, finalParams, {
        ...(connectedToRunningCore && options.runtime === undefined
          ? { reconnect: () => tryConnectRunningCore(runFilePath) }
          : {}),
      });
      invoker = waited.invoker;
      result = waited.result;
    } else {
      result = await invoker.call(cmd.id, finalParams);
    }
    if (
      (cmd.id === "storage.clean" || cmd.id === "storage.confirm") &&
      result &&
      typeof result === "object" &&
      isStorageRunLike(result as Record<string, unknown>) &&
      (result as Record<string, unknown>).state === "running"
    ) {
      result = await followStorageRunToEnd(
        invoker,
        result as Record<string, unknown>,
        io,
        parsed.json,
      );
    }
    if (
      connectedToRunningCore &&
      options.runtime === undefined &&
      (cmd.domain === "plugin" || cmd.domain === "plugins")
    ) {
      await unlink(commandsCachePathFor(runFilePath)).catch(() => {});
    }
    if (options.runtime === undefined && result && typeof result === "object") {
      const rec = result as Record<string, unknown>;
      if (
        cmd.id === "daemon.restart" &&
        rec.restarting === true &&
        rec.pid === undefined
      ) {
        const prevPid =
          typeof rec.previousPid === "number" ? rec.previousPid : null;
        await invoker.close();
        const newPid = await waitForRestartedCorePid(runFilePath, prevPid);
        if (newPid !== null) {
          result = { ...rec, pid: newPid };
        }
      } else if (
        (cmd.id === "daemon.upgrade" && rec.upgrading === true && rec.pid === undefined) ||
        (cmd.id === "daemon.rollback" && rec.rollingBack === true && rec.pid === undefined)
      ) {
        const prevPid = connectedToRunningCore ? (initialCoreInfo?.pid ?? null) : null;
        await invoker.close();
        const newPid = await waitForRestartedCorePid(runFilePath, prevPid);
        if (newPid !== null) {
          result = { ...rec, pid: newPid };
        }
      } else if (
        cmd.id === "daemon.install" &&
        rec.installed === true &&
        rec.pendingRestart !== true
      ) {
        const prevPid = connectedToRunningCore
          ? (initialCoreInfo?.pid ?? null)
          : null;
        if (!connectedToRunningCore || rec.pid === prevPid) {
          await invoker.close();
          const newPid = await waitForRestartedCorePid(
            runFilePath,
            connectedToRunningCore ? prevPid : null,
            8_000,
          );
          if (newPid !== null) {
            const refreshedInvoker = await tryConnectRunningCore(runFilePath);
            if (refreshedInvoker) {
              try {
                result = await refreshedInvoker.call("daemon.status", {});
              } finally {
                await refreshedInvoker.close();
              }
            } else {
              result = { ...rec, running: true, pid: newPid, mode: "launchd" };
            }
          }
        }
      }
    }
    if (parsed.json) {
      io.stdout(JSON.stringify(result, null, 2));
    } else {
      const human = formatHumanOutput(result);
      const hint = formatAutopilotSuggestionHint(result);
      io.stdout(hint ? `${human}\n${hint}` : human);
    }
    if (
      cmd.id === "autopilot.switch-driver" &&
      result &&
      typeof result === "object" &&
      (result as { ok?: unknown }).ok === false
    ) {
      return 1;
    }
    return 0;
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    const errWithData = err as { code?: unknown; data?: unknown };
    const isSupersededErr =
      errWithData?.code === -32054 ||
      errWithData?.code === "AUTOPILOT_DRIVER_SUPERSEDED" ||
      msg.includes("AUTOPILOT_DRIVER_SUPERSEDED");
    if (isSupersededErr && errWithData?.data && typeof errWithData.data === "object") {
      const data = errWithData.data as {
        readonly driver?: { readonly id?: string; readonly label?: string };
        readonly driverEpoch?: number;
      };
      const epochPart =
        typeof data.driverEpoch === "number" ? `, epoch ${data.driverEpoch}` : "";
      io.stderr(
        `Error: ${msg} (current driver: ${formatDriverLabel(data.driver)}${epochPart})`,
      );
    } else {
      io.stderr(`Error: ${msg}`);
    }
    return 1;
  } finally {
    await invoker.close();
  }
}
