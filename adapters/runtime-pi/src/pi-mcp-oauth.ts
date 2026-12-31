import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { McpExtensionOptions } from "@earendil-works/pi-coding-agent";
import {
  McpAuthRequiredError,
  McpClient,
  mcpNamespace,
  StdioTransport,
  StreamableHttpTransport,
  type McpTransport,
} from "@earendil-works/pi-mcp";
import {
  completeMcpSignIn,
  createMcpAuthProvider,
  listenForLoopbackSignIn,
  McpOAuthAuthorizationRequiredError,
  McpSignInCancelledError,
  startMcpSignIn,
  waitForLoopbackSignIn,
  type McpOAuthServerStore,
  type McpOAuthSettings,
  type McpOAuthState,
  type OAuthCallbackPage,
  type OAuthChallenge,
} from "@earendil-works/pi-mcp/oauth";
import type {
  RuntimeMcpLoginOptions,
  RuntimeMcpLoginResult,
  RuntimeMcpProbeResult,
  RuntimeMcpServerSpec,
  RuntimeMcpToolParamInfo,
} from "@mira/runtime-api";

const DEFAULT_LOGIN_TIMEOUT_MS = 300_000;
const PROBE_TIMEOUT_MS = 15_000;

export const MIRA_MCP_OAUTH_CLIENT_NAME = "Mira";

export const MIRA_MCP_OAUTH_SETTINGS: McpOAuthSettings = {
  clientName: MIRA_MCP_OAUTH_CLIENT_NAME,
  clientRegistration: "dcr",
};

function isLegacyNonMiraOAuthState(state: McpOAuthState | undefined): boolean {
  if (!state?.tokens) return false;
  // Tokens persisted without `clientInformation` came from an external Client ID
  // Metadata Document rather than Mira's dynamic client registration.
  if (!state.clientInformation) return true;
  const info = state.clientInformation as {
    readonly client_id?: string;
    readonly client_name?: string;
  };
  if (info.client_id?.includes("pi.dev/oauth")) return true;
  if (
    typeof info.client_name === "string" &&
    info.client_name.trim().toLowerCase() === "pi"
  ) {
    return true;
  }
  return false;
}

function storeKeys(
  name: string,
  serverUrl: string,
): { readonly key: string; readonly legacyKey: string } {
  const legacyKey = String(new URL(serverUrl));
  return { key: `${mcpNamespace(name)}|${legacyKey}`, legacyKey };
}

function parseStates(raw: string): Record<string, McpOAuthState> {
  if (!raw.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed)
      ? (parsed as Record<string, McpOAuthState>)
      : {};
  } catch {
    return {};
  }
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir();
  if (
    value.startsWith("~/") ||
    (process.platform === "win32" && value.startsWith("~\\"))
  ) {
    return path.join(os.homedir(), value.slice(2));
  }
  return value;
}

function usesOAuth(spec: RuntimeMcpServerSpec): boolean {
  const isHttp =
    spec.transport === "http" ||
    (!spec.transport && typeof spec.url === "string" && spec.url.length > 0);
  if (!isHttp || !spec.url) return false;
  return !Object.keys(spec.headers ?? {}).some(
    (h) => h.toLowerCase() === "authorization",
  );
}

function renderCallbackPage(page: OAuthCallbackPage): string {
  const title = page.ok
    ? "授权成功 · Authorization Complete"
    : "授权失败 · Authorization Failed";
  const body = page.ok
    ? "已完成 MCP 服务授权，现在可以关闭此页面返回 Mira。"
    : `${page.message}${page.details ? ` (${page.details})` : ""}`;
  const accent = page.ok ? "#10b981" : "#ef4444";
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; background: #141416; color: #ededf0; }
    .card { max-width: 420px; padding: 28px 32px; border-radius: 14px; background: #1c1c20; border: 1px solid rgba(255,255,255,0.08); text-align: center; }
    .dot { width: 10px; height: 10px; border-radius: 999px; background: ${accent}; display: inline-block; margin-bottom: 12px; }
    h1 { font-size: 16px; font-weight: 500; margin: 0 0 8px; }
    p { font-size: 13px; line-height: 1.6; color: #a0a0ab; margin: 0; }
  </style>
</head>
<body>
  <div class="card">
    <span class="dot"></span>
    <h1>${escapeHtml(title)}</h1>
    <p>${escapeHtml(body)}</p>
  </div>
</body>
</html>`;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/**
 * Isolated MCP OAuth credential store persisted in `<miraHome>/pi/mcp-auth.json` (`0600`).
 * Implements the exact public contract expected by `createMcpExtension({ credentials })`.
 */
export class PiMcpCredentialStore {
  readonly filePath: string;
  private readonly refreshLocks = new Map<string, Promise<unknown>>();

  constructor(agentDir: string) {
    this.filePath = path.join(agentDir, "mcp-auth.json");
  }

  private readAll(): Record<string, McpOAuthState> {
    if (!fs.existsSync(this.filePath)) return {};
    try {
      return parseStates(fs.readFileSync(this.filePath, "utf8"));
    } catch {
      return {};
    }
  }

  private writeAll(states: Record<string, McpOAuthState>): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${this.filePath}.tmp-${process.pid}-${randomUUID()}`;
    try {
      fs.writeFileSync(tmpPath, `${JSON.stringify(states, null, 2)}\n`, {
        encoding: "utf8",
        mode: 0o600,
      });
      fs.renameSync(tmpPath, this.filePath);
    } catch (err) {
      try {
        fs.rmSync(tmpPath, { force: true });
      } catch {
        // ignore cleanup error
      }
      throw err;
    }
  }

  private async withRefreshLock<T>(
    key: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    const prior = this.refreshLocks.get(key) ?? Promise.resolve();
    const run = prior.catch(() => undefined).then(() => fn());
    this.refreshLocks.set(key, run);
    try {
      return await run;
    } finally {
      if (this.refreshLocks.get(key) === run) {
        this.refreshLocks.delete(key);
      }
    }
  }

  forServer(name: string, serverUrl: string): McpOAuthServerStore {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    return {
      load: () => {
        const states = this.readAll();
        if (states[key] || !states[legacyKey]) {
          return states[key];
        }
        states[key] = states[legacyKey];
        delete states[legacyKey];
        this.writeAll(states);
        return states[key];
      },
      save: (state: McpOAuthState) => {
        const states = this.readAll();
        states[key] = state;
        this.writeAll(states);
      },
      withRefreshLock: <T>(fn: () => Promise<T>) =>
        this.withRefreshLock(key, fn),
    };
  }

  tokens(name: string, serverUrl: string): McpOAuthState["tokens"] {
    try {
      const { key, legacyKey } = storeKeys(name, serverUrl);
      const states = this.readAll();
      return (states[key] ?? states[legacyKey])?.tokens;
    } catch {
      return undefined;
    }
  }

  remove(name: string, serverUrl: string): boolean {
    const { key, legacyKey } = storeKeys(name, serverUrl);
    const states = this.readAll();
    const stored =
      key in states ? key : legacyKey in states ? legacyKey : undefined;
    if (!stored) return false;
    delete states[stored];
    this.writeAll(states);
    return true;
  }

  asExtensionCredentials(): NonNullable<McpExtensionOptions["credentials"]> {
    return this as unknown as NonNullable<McpExtensionOptions["credentials"]>;
  }
}

export function hasStoredPiMcpAuth(
  store: PiMcpCredentialStore,
  spec: RuntimeMcpServerSpec,
): boolean {
  if (!usesOAuth(spec) || !spec.url) return false;
  const tokens = store.tokens(spec.name, spec.url);
  return Boolean(tokens?.access_token || tokens?.refresh_token);
}

function buildTransport(
  spec: RuntimeMcpServerSpec,
  cwd: string,
  store: PiMcpCredentialStore,
  onChallenge: (challenge: OAuthChallenge) => void,
): McpTransport {
  const isHttp =
    spec.transport === "http" ||
    (!spec.transport && typeof spec.url === "string" && spec.url.length > 0);

  if (isHttp) {
    if (!spec.url) {
      throw new Error(`HTTP MCP server "${spec.name}" is missing "url"`);
    }
    const authProvider = usesOAuth(spec)
      ? createMcpAuthProvider({
          serverUrl: spec.url,
          store: store.forServer(spec.name, spec.url),
          settings: () => MIRA_MCP_OAUTH_SETTINGS,
          onChallenge,
          clientName: MIRA_MCP_OAUTH_CLIENT_NAME,
        })
      : undefined;
    return new StreamableHttpTransport({
      url: spec.url,
      ...(spec.headers ? { headers: { ...spec.headers } } : {}),
      ...(authProvider ? { authProvider } : {}),
    });
  }

  if (!spec.command) {
    throw new Error(`Stdio MCP server "${spec.name}" is missing "command"`);
  }
  return new StdioTransport({
    command: expandHome(spec.command),
    ...(spec.args ? { args: spec.args.map(expandHome) } : {}),
    cwd: path.resolve(cwd, expandHome(spec.cwd ?? ".")),
    ...(spec.env ? { env: { ...spec.env } } : {}),
    stderr: "pipe",
  });
}

export function isNeedsAuthError(err: unknown): boolean {
  return (
    err instanceof McpOAuthAuthorizationRequiredError ||
    err instanceof McpAuthRequiredError
  );
}

function formatSchemaType(prop: Record<string, unknown>): string | undefined {
  if (typeof prop.type === "string") {
    if (prop.type === "array") {
      const items =
        prop.items && typeof prop.items === "object" && !Array.isArray(prop.items)
          ? (prop.items as Record<string, unknown>)
          : undefined;
      if (items && typeof items.type === "string") {
        return `${items.type}[]`;
      }
      return "array";
    }
    return prop.type;
  }
  if (Array.isArray(prop.type)) {
    const types = prop.type.filter((x): x is string => typeof x === "string");
    if (types.length > 0) return types.join(" | ");
  }
  if (Array.isArray(prop.enum) && prop.enum.length > 0) {
    return "enum";
  }
  const union = Array.isArray(prop.anyOf)
    ? prop.anyOf
    : Array.isArray(prop.oneOf)
      ? prop.oneOf
      : undefined;
  if (union) {
    const labels = union
      .map((branch) =>
        branch && typeof branch === "object" && !Array.isArray(branch)
          ? formatSchemaType(branch as Record<string, unknown>)
          : undefined,
      )
      .filter((x): x is string => Boolean(x));
    if (labels.length > 0) {
      return [...new Set(labels)].join(" | ");
    }
  }
  return undefined;
}

function extractToolParams(
  inputSchema: Record<string, unknown> | undefined,
): readonly RuntimeMcpToolParamInfo[] | undefined {
  if (!inputSchema || typeof inputSchema !== "object") return undefined;
  const props = inputSchema.properties;
  if (!props || typeof props !== "object" || Array.isArray(props)) {
    return undefined;
  }
  const requiredSet = new Set(
    Array.isArray(inputSchema.required)
      ? inputSchema.required.filter((x): x is string => typeof x === "string")
      : [],
  );
  const entries = Object.entries(props as Record<string, unknown>);
  if (entries.length === 0) return undefined;

  const out: RuntimeMcpToolParamInfo[] = [];
  for (const [name, raw] of entries) {
    const required = requiredSet.has(name);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      out.push({ name, ...(required ? { required: true } : {}) });
      continue;
    }
    const prop = raw as Record<string, unknown>;
    const type = formatSchemaType(prop);
    const description =
      typeof prop.description === "string" && prop.description.trim().length > 0
        ? prop.description.trim()
        : undefined;
    out.push({
      name,
      ...(type ? { type } : {}),
      ...(required ? { required: true } : {}),
      ...(description ? { description } : {}),
    });
  }
  // Show required parameters first, preserving schema order within each group.
  return out.sort((a, b) => Number(Boolean(b.required)) - Number(Boolean(a.required)));
}

export async function probePiMcpServer(
  store: PiMcpCredentialStore,
  spec: RuntimeMcpServerSpec,
  options?: { readonly cwd?: string; readonly signal?: AbortSignal },
): Promise<RuntimeMcpProbeResult> {
  const cwd = options?.cwd ?? process.cwd();
  const hasStoredAuth = hasStoredPiMcpAuth(store, spec);
  let lastChallenge: OAuthChallenge | undefined;
  const client = new McpClient({
    name: "Mira",
    version: "0.1.0",
    requestTimeoutMs: PROBE_TIMEOUT_MS,
  });

  const abortSignal = options?.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)])
    : AbortSignal.timeout(PROBE_TIMEOUT_MS);

  const onAbort = () => {
    void client.close();
  };
  abortSignal.addEventListener("abort", onAbort, { once: true });

  try {
    const transport = buildTransport(spec, cwd, store, (c) => {
      lastChallenge = c;
    });
    const init = await client.connect(transport);
    const tools = await client.listTools({ signal: abortSignal });
    const mappedTools = tools.map((t) => {
      const params = extractToolParams(t.inputSchema);
      return {
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        ...(t.description ? { description: t.description } : {}),
        ...(t.annotations?.readOnlyHint !== undefined
          ? { readOnlyHint: t.annotations.readOnlyHint }
          : {}),
        ...(t.annotations?.destructiveHint !== undefined
          ? { destructiveHint: t.annotations.destructiveHint }
          : {}),
        ...(t.annotations?.idempotentHint !== undefined
          ? { idempotentHint: t.annotations.idempotentHint }
          : {}),
        ...(t.annotations?.openWorldHint !== undefined
          ? { openWorldHint: t.annotations.openWorldHint }
          : {}),
        ...(params ? { params } : {}),
      };
    });
    return {
      name: spec.name,
      state: "connected",
      toolNames: mappedTools.map((t) => t.name),
      tools: mappedTools,
      ...(init.serverInfo
        ? {
            serverInfo: {
              name: init.serverInfo.name,
              ...(init.serverInfo.version
                ? { version: init.serverInfo.version }
                : {}),
              ...(init.serverInfo.title ? { title: init.serverInfo.title } : {}),
            },
          }
        : {}),
      ...(init.protocolVersion ? { protocolVersion: init.protocolVersion } : {}),
      ...(init.instructions?.trim()
        ? { instructions: init.instructions.trim() }
        : {}),
      hasResources: Boolean(init.capabilities?.resources),
      hasPrompts: Boolean(init.capabilities?.prompts),
      hasStoredAuth: hasStoredPiMcpAuth(store, spec),
    };
  } catch (err) {
    if (isNeedsAuthError(err) || lastChallenge !== undefined) {
      return {
        name: spec.name,
        state: "needs-auth",
        toolNames: [],
        hasStoredAuth,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    return {
      name: spec.name,
      state: "failed",
      toolNames: [],
      hasStoredAuth,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    abortSignal.removeEventListener("abort", onAbort);
    await client.close().catch(() => undefined);
  }
}

export async function loginPiMcpServer(
  store: PiMcpCredentialStore,
  spec: RuntimeMcpServerSpec,
  options?: RuntimeMcpLoginOptions,
): Promise<RuntimeMcpLoginResult> {
  if (!usesOAuth(spec) || !spec.url) {
    throw new Error(
      `MCP server "${spec.name}" does not use OAuth authentication`,
    );
  }

  const cwd = options?.cwd ?? process.cwd();
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS;
  const serverStore = store.forServer(spec.name, spec.url);
  let challenge: OAuthChallenge | undefined;

  // Clear tokens before probing when forcing re-authorization or migrating away
  // from a legacy non-Mira OAuth grant so the browser consent screen runs as Mira.
  const existingState = await serverStore.load();
  const hasLegacyAuth = isLegacyNonMiraOAuthState(existingState);
  if (existingState && (hasLegacyAuth || options?.force)) {
    const cleaned: McpOAuthState = { serverUrl: existingState.serverUrl };
    if (!hasLegacyAuth && existingState.clientInformation) {
      cleaned.clientInformation = existingState.clientInformation;
    }
    if (existingState.discovery) {
      cleaned.discovery = existingState.discovery;
    }
    await serverStore.save(cleaned);
  }

  // 1. Probe first: if already authorized (or refresh succeeds), return immediately;
  //    otherwise capture any WWW-Authenticate OAuth challenge from the 401 response.
  const initialClient = new McpClient({
    name: MIRA_MCP_OAUTH_CLIENT_NAME,
    version: "0.1.0",
    requestTimeoutMs: PROBE_TIMEOUT_MS,
  });
  try {
    const transport = buildTransport(spec, cwd, store, (c) => {
      challenge = c;
    });
    await initialClient.connect(transport);
    const tools = await initialClient.listTools({
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
    return {
      name: spec.name,
      alreadySignedIn: true,
      toolNames: tools.map((t) => t.name),
    };
  } catch (err) {
    if (!isNeedsAuthError(err) && challenge === undefined) {
      throw new Error(
        `MCP server "${spec.name}" failed to connect: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  } finally {
    await initialClient.close().catch(() => undefined);
  }

  // 2. Run browser PKCE loopback OAuth flow using Mira's DCR client identity
  const signal = options?.signal
    ? AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)])
    : AbortSignal.timeout(timeoutMs);

  const { callback, redirectUrl } = await listenForLoopbackSignIn({
    serverUrl: spec.url,
    store: serverStore,
    settings: MIRA_MCP_OAUTH_SETTINGS,
    renderPage: renderCallbackPage,
  });

  try {
    const signInOpts = {
      serverUrl: spec.url,
      store: serverStore,
      settings: MIRA_MCP_OAUTH_SETTINGS,
      redirectUrl,
      ...(challenge ? { challenge } : {}),
      signal,
      clientName: MIRA_MCP_OAUTH_CLIENT_NAME,
    };
    const authorization = await startMcpSignIn(signInOpts);
    if (authorization.kind === "redirect") {
      options?.onAuthorizationUrl?.(authorization.authorizationUrl);
      const response = await waitForLoopbackSignIn({
        callback,
        authorization,
        signal,
      });
      await completeMcpSignIn({ ...signInOpts, authorization, response });
    }
  } catch (err) {
    if (err instanceof McpSignInCancelledError) {
      throw new Error(
        `Sign-in to MCP server "${spec.name}" timed out or was cancelled`,
      );
    }
    throw err;
  } finally {
    await callback.close().catch(() => undefined);
  }

  // 3. Reconnect with newly saved credentials to verify and list available tools
  const verify = await probePiMcpServer(store, spec, { cwd });
  if (verify.state !== "connected") {
    throw new Error(
      verify.error ??
        `Signed in to MCP server "${spec.name}", but verification failed`,
    );
  }
  return {
    name: spec.name,
    alreadySignedIn: false,
    toolNames: verify.toolNames,
  };
}
