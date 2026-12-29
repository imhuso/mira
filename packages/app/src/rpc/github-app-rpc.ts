import { optionalString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const STATUS_SCHEMA = {
  type: "object",
  properties: {
    configured: { type: "boolean" },
    appId: { type: "string" },
    installationId: { type: "integer" },
    slug: { type: "string" },
    botLogin: { type: "string" },
    appSettingsUrl: { type: "string" },
    hasPrivateKey: { type: "boolean" },
    tokenAvailable: { type: "boolean" },
    tokenExpiresAt: { type: "string" },
    repositories: { type: "array", items: { type: "string" } },
    rateLimit: {
      type: "object",
      properties: {
        limit: { type: "integer" },
        remaining: { type: "integer" },
        resetAt: { type: "string" },
      },
      required: ["limit", "remaining", "resetAt"],
    },
    pendingConnect: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["create", "install"] },
        url: { type: "string" },
        expiresAt: { type: "string" },
      },
      required: ["mode", "url", "expiresAt"],
    },
    lastError: { type: "string" },
  },
  required: ["configured", "hasPrivateKey", "tokenAvailable"],
} as const;

/** `github app *`: GitHub App credentials whose tokens carry a separate API quota. */
export function registerGithubAppRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "github.app.status",
    domain: "github",
    action: "app.status",
    kind: "query",
    description:
      "Show the GitHub App configuration, current installation token expiry and covered repositories",
    inputSchema: { type: "object", properties: {} },
    outputSchema: STATUS_SCHEMA,
    handler: () => ctx.githubApp.status(),
  });

  ctx.commands.register({
    id: "github.app.set",
    domain: "github",
    action: "app.set",
    kind: "command",
    description:
      "Configure the GitHub App (App ID, installation ID, private key) used for automation traffic; the key is kept in the system keychain",
    inputSchema: {
      type: "object",
      properties: {
        appId: {
          type: "string",
          description: "GitHub App ID (or Client ID); keeps the current value when omitted",
        },
        installationId: {
          type: "integer",
          description: "Installation ID (from the installation settings URL); keeps the current value when omitted",
        },
        privateKeyFile: {
          type: "string",
          format: "local-path",
          description: "Path to the downloaded .pem private key",
        },
        privateKey: {
          type: "string",
          description: "Private key PEM content (alternative to privateKeyFile)",
        },
      },
    },
    outputSchema: STATUS_SCHEMA,
    handler: (p) => {
      const appId = optionalString(p, "appId");
      const privateKeyFile = optionalString(p, "privateKeyFile");
      const privateKey = optionalString(p, "privateKey");
      let installationId: number | undefined;
      if (p.installationId !== undefined) {
        if (
          typeof p.installationId !== "number" ||
          !Number.isSafeInteger(p.installationId) ||
          p.installationId <= 0
        ) {
          throw new RpcParamError('Invalid "installationId": expected positive integer');
        }
        installationId = p.installationId;
      }
      if (privateKeyFile !== undefined && privateKey !== undefined) {
        throw new RpcParamError('Pass only one of "privateKeyFile" and "privateKey"');
      }
      return ctx.githubApp.configure({
        ...(appId !== undefined ? { appId } : {}),
        ...(installationId !== undefined ? { installationId } : {}),
        ...(privateKeyFile !== undefined ? { privateKeyFile } : {}),
        ...(privateKey !== undefined ? { privateKey } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "github.app.clear",
    domain: "github",
    action: "app.clear",
    kind: "command",
    destructive: true,
    description:
      "Remove the GitHub App configuration and its keychain private key; GitHub access falls back to personal credentials",
    inputSchema: { type: "object", properties: {} },
    outputSchema: STATUS_SCHEMA,
    handler: () => ctx.githubApp.clear(),
  });

  ctx.commands.register({
    id: "github.app.connect",
    domain: "github",
    action: "app.connect",
    kind: "command",
    description:
      "Connect a GitHub App through the browser: creates a private App for you (or installs the existing one) and stores its key in the system keychain",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description:
            "Name for the new App (must not match an existing GitHub App, user or organization name; defaults to \"Mira <user>\")",
        },
        openBrowser: {
          type: "boolean",
          description: "Open the connect page in the system browser (defaults to true)",
        },
        wait: {
          type: "boolean",
          description: "Wait until the browser flow finishes (up to 10 minutes)",
        },
      },
    },
    outputSchema: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["create", "install"] },
        url: { type: "string" },
        port: { type: "integer" },
        expiresAt: { type: "string" },
        outcome: { type: "string", enum: ["completed", "expired", "cancelled", "failed"] },
        error: { type: "string" },
      },
      required: ["mode", "url", "port", "expiresAt"],
    },
    handler: (p) => {
      const name = optionalString(p, "name");
      if (p.openBrowser !== undefined && typeof p.openBrowser !== "boolean") {
        throw new RpcParamError('Invalid "openBrowser": expected boolean');
      }
      if (p.wait !== undefined && typeof p.wait !== "boolean") {
        throw new RpcParamError('Invalid "wait": expected boolean');
      }
      return ctx.githubApp.connect({
        ...(name !== undefined ? { name } : {}),
        ...(p.openBrowser !== undefined ? { openBrowser: p.openBrowser } : {}),
        ...(p.wait !== undefined ? { wait: p.wait } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "github.app.token",
    domain: "github",
    action: "app.token",
    kind: "query",
    description:
      "Print a current GitHub App installation token (auto-renewed) for tools outside Mira, e.g. GH_TOKEN=$(mira github app token)",
    inputSchema: {
      type: "object",
      properties: {
        repo: {
          type: "string",
          description: "Optional owner/repo; fails when the installation does not cover it",
        },
      },
    },
    outputSchema: { type: "string" },
    handler: (p) => {
      const repo = optionalString(p, "repo")?.trim();
      if (repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
        throw new RpcParamError('Invalid "repo": expected owner/repo');
      }
      return ctx.githubApp.issueToken(repo || undefined);
    },
  });
}
