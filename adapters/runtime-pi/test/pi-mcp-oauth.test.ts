import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  loginPiMcpServer,
  MIRA_MCP_OAUTH_CLIENT_NAME,
  PiMcpCredentialStore,
  probePiMcpServer,
} from "../src/pi-mcp-oauth.ts";
import { toPiMcpEntry } from "../src/pi-runtime.ts";

interface MockOAuthMcpServer {
  readonly baseUrl: string;
  readonly mcpUrl: string;
  readonly registrations: Array<Record<string, unknown>>;
  readonly authorizedClientIds: string[];
  close(): Promise<void>;
}

async function startMockOAuthMcpServer(): Promise<MockOAuthMcpServer> {
  const registrations: Array<Record<string, unknown>> = [];
  const authorizedClientIds: string[] = [];
  const validTokens = new Set<string>(["legacy-pi-token"]);
  let clientSeq = 0;
  let baseUrl = "";

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");

    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-protected-resource"
    ) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          resource: `${baseUrl}/mcp`,
          authorization_servers: [baseUrl],
        }),
      );
      return;
    }

    if (
      req.method === "GET" &&
      url.pathname === "/.well-known/oauth-authorization-server"
    ) {
      // Mirrors Cloudflare MCP: advertises BOTH `client_id_metadata_document_supported: true`
      // AND `registration_endpoint` so we verify Mira never falls back to pi.dev CIMD.
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          issuer: baseUrl,
          authorization_endpoint: `${baseUrl}/authorize`,
          token_endpoint: `${baseUrl}/token`,
          registration_endpoint: `${baseUrl}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          token_endpoint_auth_methods_supported: ["none"],
          code_challenge_methods_supported: ["S256"],
          client_id_metadata_document_supported: true,
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/register") {
      const body = await readBody(req);
      const payload = JSON.parse(body) as Record<string, unknown>;
      registrations.push(payload);
      const clientId = `mira-dcr-client-${++clientSeq}`;
      res.writeHead(201, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          client_id: clientId,
          client_name: payload.client_name,
          redirect_uris: payload.redirect_uris,
          token_endpoint_auth_method: "none",
        }),
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/token") {
      const body = await readBody(req);
      const params = new URLSearchParams(body);
      const clientId = params.get("client_id") ?? "";
      authorizedClientIds.push(clientId);
      const token = `mira-token-${authorizedClientIds.length}`;
      validTokens.add(token);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          access_token: token,
          token_type: "Bearer",
          expires_in: 3600,
          refresh_token: `refresh-${authorizedClientIds.length}`,
        }),
      );
      return;
    }

    if (url.pathname === "/mcp") {
      const auth = req.headers.authorization ?? "";
      const bearer = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!bearer || !validTokens.has(bearer)) {
        res.writeHead(401, {
          "content-type": "application/json",
          "www-authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
        });
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }

      if (req.method === "DELETE") {
        res.writeHead(200);
        res.end();
        return;
      }

      if (req.method === "GET") {
        res.writeHead(405);
        res.end();
        return;
      }

      const body = await readBody(req);
      const rpc = JSON.parse(body) as {
        readonly id?: number | string;
        readonly method: string;
      };
      if (rpc.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              protocolVersion: "2025-03-26",
              capabilities: { tools: {} },
              serverInfo: { name: "cloudflare-mock", version: "1.0.0" },
            },
          }),
        );
        return;
      }
      if (rpc.method === "notifications/initialized") {
        res.writeHead(202);
        res.end();
        return;
      }
      if (rpc.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: rpc.id,
            result: {
              tools: [
                {
                  name: "workers_list",
                  description: "List Cloudflare Workers",
                  annotations: { readOnlyHint: true },
                  inputSchema: {
                    type: "object",
                    required: ["account_id"],
                    properties: {
                      tags: {
                        type: "array",
                        items: { type: "string" },
                        description: "Optional tag filters",
                      },
                      account_id: {
                        type: "string",
                        description: "Cloudflare account identifier",
                      },
                    },
                  },
                },
              ],
            },
          }),
        );
        return;
      }
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Failed to bind mock OAuth server");
  }
  baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    mcpUrl: `${baseUrl}/mcp`,
    registrations,
    authorizedClientIds,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  };
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

describe("MCP OAuth Mira client identity", () => {
  const tempDirs: string[] = [];
  const servers: MockOAuthMcpServer[] = [];

  afterEach(async () => {
    await Promise.all(servers.splice(0).map((s) => s.close()));
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("registers dynamically as 'Mira' (never pi.dev CIMD) and renders Mira callback page", async () => {
    const mock = await startMockOAuthMcpServer();
    servers.push(mock);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-oauth-"));
    tempDirs.push(tmpDir);
    const store = new PiMcpCredentialStore(tmpDir);

    let capturedAuthUrl = "";
    let callbackHtml = "";

    const result = await loginPiMcpServer(
      store,
      {
        name: "cloudflare",
        transport: "http",
        url: mock.mcpUrl,
      },
      {
        onAuthorizationUrl: (authUrl) => {
          capturedAuthUrl = authUrl;
          const parsed = new URL(authUrl);
          const redirectUri = parsed.searchParams.get("redirect_uri")!;
          const state = parsed.searchParams.get("state")!;
          const cb = new URL(redirectUri);
          cb.searchParams.set("code", "mock-auth-code");
          cb.searchParams.set("state", state);
          void fetch(cb.href).then(async (r) => {
            callbackHtml = await r.text();
          });
        },
      },
    );

    expect(result).toEqual({
      name: "cloudflare",
      alreadySignedIn: false,
      toolNames: ["workers_list"],
    });
    expect(mock.registrations).toHaveLength(1);
    expect(mock.registrations[0]?.client_name).toBe("Mira");
    expect(capturedAuthUrl).not.toContain("pi.dev");
    expect(new URL(capturedAuthUrl).searchParams.get("client_id")).toBe(
      "mira-dcr-client-1",
    );
    expect(callbackHtml).toContain("Mira");
    expect(callbackHtml.toLowerCase()).not.toContain("pi.dev");

    const probed = await probePiMcpServer(store, {
      name: "cloudflare",
      transport: "http",
      url: mock.mcpUrl,
    });
    expect(probed.tools?.[0]?.params).toEqual([
      {
        name: "account_id",
        type: "string",
        required: true,
        description: "Cloudflare account identifier",
      },
      {
        name: "tags",
        type: "string[]",
        description: "Optional tag filters",
      },
    ]);
  });

  it("replaces legacy non-Mira CIMD grants and supports forced re-authorization", async () => {
    const mock = await startMockOAuthMcpServer();
    servers.push(mock);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-legacy-"));
    tempDirs.push(tmpDir);
    const store = new PiMcpCredentialStore(tmpDir);

    // Seed a legacy CIMD token (tokens without `clientInformation`, as produced by pi.dev/oauth)
    const serverStore = store.forServer("cloudflare", mock.mcpUrl);
    await serverStore.save({
      serverUrl: mock.mcpUrl,
      tokens: {
        access_token: "legacy-pi-token",
        token_type: "Bearer",
      },
    });

    const autoApproveCallback = (authUrl: string) => {
      const parsed = new URL(authUrl);
      const cb = new URL(parsed.searchParams.get("redirect_uri")!);
      cb.searchParams.set("code", "fresh-code");
      cb.searchParams.set("state", parsed.searchParams.get("state")!);
      void fetch(cb.href);
    };

    // Even though `legacy-pi-token` is accepted by `/mcp`, login migrates to Mira DCR
    const migrated = await loginPiMcpServer(
      store,
      { name: "cloudflare", transport: "http", url: mock.mcpUrl },
      { onAuthorizationUrl: autoApproveCallback },
    );
    expect(migrated.alreadySignedIn).toBe(false);
    expect(mock.registrations).toHaveLength(1);
    expect(mock.registrations[0]?.client_name).toBe(MIRA_MCP_OAUTH_CLIENT_NAME);

    // Subsequent normal login without `force` reuses the valid Mira token
    const reused = await loginPiMcpServer(store, {
      name: "cloudflare",
      transport: "http",
      url: mock.mcpUrl,
    });
    expect(reused.alreadySignedIn).toBe(true);

    // Re-authorizing with `force: true` opens browser flow again as Mira
    let forcedAuthUrl = "";
    const forced = await loginPiMcpServer(
      store,
      { name: "cloudflare", transport: "http", url: mock.mcpUrl },
      {
        force: true,
        onAuthorizationUrl: (url) => {
          forcedAuthUrl = url;
          autoApproveCallback(url);
        },
      },
    );
    expect(forced.alreadySignedIn).toBe(false);
    expect(forcedAuthUrl).toContain("client_id=mira-dcr-client-");
    expect(forcedAuthUrl).not.toContain("pi.dev");
  });

  it("pins Mira DCR OAuth settings on session HTTP MCP entries without static Authorization header", () => {
    const oauthEntry = toPiMcpEntry({
      name: "cloudflare",
      transport: "http",
      url: "https://mcp.cloudflare.com/mcp",
      disabledTools: ["workers_delete", "d1_drop"],
    });
    expect(oauthEntry?.config).toMatchObject({
      url: "https://mcp.cloudflare.com/mcp",
      exposure: "direct",
      toolExposure: {
        workers_delete: "hidden",
        d1_drop: "hidden",
      },
      oauth: {
        clientName: "Mira",
        clientRegistration: "dcr",
      },
    });

    const bearerEntry = toPiMcpEntry({
      name: "private-mcp",
      transport: "http",
      url: "https://example.com/mcp",
      headers: { Authorization: "Bearer sk-test" },
    });
    expect(bearerEntry?.config).not.toHaveProperty("oauth");
  });

  it("locks refreshes per server so a stalled server does not block another server while serializing same-server refreshes", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mira-mcp-lock-"));
    tempDirs.push(tmpDir);
    const store = new PiMcpCredentialStore(tmpDir);
    const serverAUrl = "https://a.example.com/mcp";
    const serverBUrl = "https://b.example.com/mcp";
    const serverA = store.forServer("server-a", serverAUrl);
    const serverB = store.forServer("server-b", serverBUrl);

    const events: string[] = [];
    let releaseA1!: () => void;
    let markA1Started!: () => void;
    const a1Started = new Promise<void>((resolve) => {
      markA1Started = resolve;
    });
    const a1Gate = new Promise<void>((resolve) => {
      releaseA1 = resolve;
    });
    let a1Finished = false;

    const refreshA1 = serverA.withRefreshLock(async () => {
      events.push("a1:start");
      markA1Started();
      await a1Gate;
      await serverA.save({
        serverUrl: serverAUrl,
        tokens: { access_token: "token-a1", token_type: "Bearer" },
      });
      a1Finished = true;
      events.push("a1:end");
    });

    await a1Started;

    // A second refresh on server A must wait for a1 to finish.
    const refreshA2 = serverA.withRefreshLock(async () => {
      events.push("a2:start");
      expect(a1Finished).toBe(true);
      await serverA.save({
        serverUrl: serverAUrl,
        tokens: { access_token: "token-a2", token_type: "Bearer" },
      });
      events.push("a2:end");
    });

    // Server B must complete while server A's first refresh is still blocked.
    const refreshB = serverB.withRefreshLock(async () => {
      events.push("b:start");
      await serverB.save({
        serverUrl: serverBUrl,
        tokens: { access_token: "token-b", token_type: "Bearer" },
      });
      events.push("b:end");
    });

    let bTimeout: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        refreshB,
        new Promise<never>((_, reject) => {
          bTimeout = setTimeout(
            () =>
              reject(
                new Error(
                  "server B refresh was blocked by server A's in-flight refresh",
                ),
              ),
            1_000,
          );
        }),
      ]);
      expect(a1Finished).toBe(false);
      expect(events).not.toContain("a2:start");
    } finally {
      if (bTimeout) clearTimeout(bTimeout);
      releaseA1();
    }

    await Promise.all([refreshA1, refreshA2]);

    expect(events.indexOf("b:end")).toBeLessThan(events.indexOf("a1:end"));
    expect(events.indexOf("a1:end")).toBeLessThan(events.indexOf("a2:start"));
    expect(store.tokens("server-a", serverAUrl)?.access_token).toBe("token-a2");
    expect(store.tokens("server-b", serverBUrl)?.access_token).toBe("token-b");
  });
});
