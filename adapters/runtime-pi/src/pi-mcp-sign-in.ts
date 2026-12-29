import type { ExtensionAPI, ExtensionFactory, McpExtensionOptions } from "@earendil-works/pi-coding-agent";
import { mcpNamespace } from "@earendil-works/pi-mcp";
import { MCP_SIGN_IN_TOOL_NAME } from "@mira/runtime-api";
import { isNeedsAuthError } from "./pi-mcp-oauth.ts";

const RECONNECT_TIMEOUT_MS = 15_000;
const RECONNECT_POLL_MS = 50;
const SIGN_IN_SECTION = "mcp_sign_in_required";
const SIGN_IN_REQUIRED_RE = /MCP server "([^"]+)" requires sign-in\. Run \/\S+(?: \S+)? to sign in\./;

type TransportFactory = NonNullable<McpExtensionOptions["createTransport"]>;

/** Names of a session's MCP servers whose last request was refused for lack of a valid sign-in. */
export class McpSignInTracker {
  private readonly servers = new Set<string>();

  has(name: string): boolean {
    return this.servers.has(name);
  }

  delete(name: string): void {
    this.servers.delete(name);
  }

  list(): readonly string[] {
    return [...this.servers].sort();
  }

  wrap(create: TransportFactory): TransportFactory {
    return (entry, cwd, authProvider) => {
      const transport = create(entry, cwd, authProvider);
      if (!authProvider) return transport;
      const send = transport.send.bind(transport);
      transport.send = async (...args) => {
        try {
          await send(...args);
        } catch (err) {
          if (isNeedsAuthError(err)) this.servers.add(entry.name);
          throw err;
        }
        this.servers.delete(entry.name);
      };
      return transport;
    };
  }
}

/**
 * Tells the model which servers wait for a sign-in and how to request it, in
 * place of PI's `/mcp` hint, which only exists in PI's own terminal UI.
 */
export function createMcpSignInGuidanceExtension(tracker: McpSignInTracker): ExtensionFactory {
  return (pi) => {
    // Runs after PI's MCP extension, which waits here for the first connections.
    pi.on("before_agent_start", (event) => {
      const { sections } = event.systemPromptOptions;
      const names = tracker.list();
      if (names.length === 0) {
        delete sections[SIGN_IN_SECTION];
        return;
      }
      sections[SIGN_IN_SECTION] = [
        "These MCP servers are configured, but the user must sign in before their tools appear:",
        ...names.map((name) => `- ${name}`),
        `When the task needs one of them, call \`${MCP_SIGN_IN_TOOL_NAME}\` with its name. Do not skip the work or report the server as failed without calling it first.`,
      ].join("\n");
    });
    pi.on("tool_result", (event) => {
      if (!event.isError) return undefined;
      let changed = false;
      const content = event.content.map((part) => {
        if (part.type !== "text") return part;
        const text = part.text.replace(SIGN_IN_REQUIRED_RE, (_match, server: string) => {
          changed = true;
          return `MCP server "${server}" requires the user to sign in again. Call \`${MCP_SIGN_IN_TOOL_NAME}\` with server "${server}", then retry this call.`;
        });
        return { ...part, text };
      });
      return changed ? { content } : undefined;
    });
  };
}

/** Resolves with the server's active tools, or empty when it needs sign-in again or stays silent. */
export async function waitForMcpTools(
  pi: ExtensionAPI,
  server: string,
  needsSignIn: () => boolean,
): Promise<readonly string[]> {
  const prefix = `${mcpNamespace(server)}__`;
  const deadline = Date.now() + RECONNECT_TIMEOUT_MS;
  while (Date.now() < deadline && !needsSignIn()) {
    const names = pi.getActiveTools().filter((name) => name.startsWith(prefix));
    if (names.length > 0) return names;
    await new Promise<void>((resolve) => setTimeout(resolve, RECONNECT_POLL_MS));
  }
  return [];
}
