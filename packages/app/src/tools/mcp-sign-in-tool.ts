import type { Kernel } from "@mira/kernel";
import { MCP_SIGN_IN_TOOL_NAME } from "@mira/runtime-api";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import { CAPABILITY_UPDATED_TOPIC, type WorkspaceCapabilityService } from "../capability-service.ts";
import { isEnglishUiLanguage, type MiraConfigStore } from "../mira-config.ts";
import type { SessionService } from "../session-service.ts";
import type { UnattendedService } from "../unattended-service.ts";
import type { AskManager } from "./ask-tool.ts";

export const CORE_MCP_SIGN_IN_TOOL_PROVIDER_ID = "mira.core.mcp-sign-in";

const ACTION_FIELD = "action";
const ACTION_SIGN_IN = "sign_in";

export const MCP_SIGN_IN_TOOL_DEFINITION: ToolDefinition = {
  name: MCP_SIGN_IN_TOOL_NAME,
  description:
    "Ask the user to sign in to a configured MCP server that needs authorization, wait for them, and make the server's tools available in this session. Call it when the task needs such a server, instead of reporting it as unavailable or running a login command.",
  toolClass: "read-only",
  display: {
    title: { zh: "登录外部服务", en: "Service Sign-in" },
    verb: { zh: "已处理登录", en: "Handled sign-in" },
    runningVerb: { zh: "等待你登录", en: "Waiting for you to sign in" },
    summaryArgs: ["server"],
  },
  inputSchema: {
    type: "object",
    required: ["server"],
    properties: {
      server: { type: "string", description: "Configured MCP server name." },
      reason: {
        type: "string",
        description: "One short sentence for the user, in their language: what the server is needed for.",
      },
    },
  },
};

type SignInOutcome = "connected" | "sign_in" | "dismissed";

function text(value: string, isError = false): ToolResult {
  return { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) };
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function createCoreMcpSignInToolProvider(kernel: Kernel): ToolProvider {
  const capabilities = () =>
    kernel.services.tryGet<WorkspaceCapabilityService>("capabilities");
  const signInServers = (cwd?: string) =>
    (capabilities()?.listMcpServers(cwd) ?? []).filter(
      (s) => s.enabled && s.supportsOAuth && s.trustState !== "untrusted",
    );

  /** One card: resolves when the user decides, or when the server connects by any route. */
  const waitForUser = (
    asks: AskManager,
    input: {
      readonly sessionId: string;
      readonly server: string;
      readonly cwd?: string;
      readonly reason?: string;
      readonly failed: boolean;
      readonly signal?: AbortSignal;
      readonly isConnected: () => Promise<boolean>;
    },
  ): Promise<SignInOutcome> => {
    const isEn = isEnglishUiLanguage(
      kernel.services.tryGet<MiraConfigStore>("mira.config.store")?.read().language,
    );
    let resolve!: (outcome: SignInOutcome) => void;
    const promise = new Promise<SignInOutcome>((r) => {
      resolve = r;
    });
    const failure = isEn
      ? "The last sign-in did not finish. You can try again."
      : "上次登录没有完成，可以再试一次。";
    const description = [input.failed ? failure : undefined, input.reason]
      .filter(Boolean)
      .join("\n");
    let connected = false;
    const view = asks.openDecision(
      {
        sessionId: input.sessionId,
        title: isEn ? `Sign in to ${input.server} to continue` : `登录 ${input.server} 后继续`,
        ...(description ? { description } : {}),
        fields: [
          {
            name: ACTION_FIELD,
            label: isEn ? "How to proceed" : "如何继续",
            type: "single",
            required: true,
            allowCustom: false,
            options: [
              { value: ACTION_SIGN_IN, label: isEn ? "Sign in" : "去登录" },
              { value: "skip", label: isEn ? "Not now" : "暂不登录" },
            ],
          },
        ],
        userOnly: true,
        mcpSignIn: { server: input.server, ...(input.cwd ? { cwd: input.cwd } : {}) },
      },
      (result) => {
        if (connected) resolve("connected");
        else if (!result.cancelled && result.answers?.[ACTION_FIELD] === ACTION_SIGN_IN) {
          resolve("sign_in");
        } else resolve("dismissed");
      },
    );
    // Signing in from this card, another session, Settings or the CLI all end here.
    const offUpdated = kernel.events.on(CAPABILITY_UPDATED_TOPIC, () => {
      void input.isConnected().then((ok) => {
        if (!ok) return;
        connected = true;
        asks.answer(input.sessionId, view.askId, { answers: { [ACTION_FIELD]: ACTION_SIGN_IN } });
      });
    });
    const onAbort = () => {
      asks.answer(input.sessionId, view.askId, { cancelled: true });
    };
    input.signal?.addEventListener("abort", onAbort, { once: true });
    if (input.signal?.aborted) onAbort();
    return promise.finally(() => {
      offUpdated();
      input.signal?.removeEventListener("abort", onAbort);
    });
  };

  const signIn = async (
    args: Readonly<Record<string, unknown>>,
    ctx?: ToolContext,
  ): Promise<ToolResult> => {
    const sessionId = ctx?.metadata?.sessionId;
    const caps = capabilities();
    const asks = kernel.services.tryGet<AskManager>("asks");
    const sessions = kernel.services.tryGet<SessionService>("sessions");
    if (typeof sessionId !== "string" || !caps || !asks || !sessions) {
      return text(`${MCP_SIGN_IN_TOOL_NAME} requires an active session`, true);
    }
    const cwd = ctx?.cwd;
    const requested = typeof args.server === "string" ? args.server.trim() : "";
    const servers = signInServers(cwd).map((s) => s.name);
    if (!servers.includes(requested)) {
      return text(
        `No MCP server "${requested}" that uses sign-in. Available: ${servers.join(", ") || "(none)"}`,
        true,
      );
    }
    const target = { name: requested, ...(cwd ? { cwd } : {}) };
    const probe = await caps.probeMcpServer(target);
    if (probe.state === "failed") {
      return text(
        `MCP server "${requested}" could not be reached, and signing in will not fix that: ${probe.error ?? "unknown error"}`,
        true,
      );
    }
    if (probe.state === "needs-auth") {
      if (kernel.services.tryGet<UnattendedService>("unattended")?.shouldInterceptAsk(sessionId)) {
        return text(
          `The user is away and cannot sign in to "${requested}" now. Record it with \`unattended_log\` (kind "blocked"), continue with work that does not need it, and state in the result that it is waiting for sign-in.`,
        );
      }
      const isConnected = () =>
        caps.probeMcpServer(target).then(
          (p) => p.state === "connected",
          () => false,
        );
      const reason = typeof args.reason === "string" ? args.reason.trim() : "";
      let failed = false;
      for (;;) {
        const outcome = await waitForUser(asks, {
          sessionId,
          server: requested,
          ...(cwd ? { cwd } : {}),
          ...(reason ? { reason } : {}),
          failed,
          ...(ctx?.signal ? { signal: ctx.signal } : {}),
          isConnected,
        });
        if (outcome === "connected") break;
        if (outcome === "dismissed") {
          return text(
            `The user has not signed in to "${requested}". Continue with work that does not need it, and tell them this part is waiting for their sign-in; it did not fail. Do not request it again unless they ask.`,
          );
        }
        // Answered from a surface that only submits the choice (inbox): Core runs the sign-in.
        try {
          await caps.loginMcpServer(target);
          break;
        } catch (err) {
          console.warn(`[mcp] sign-in to "${requested}" failed: ${errorMessage(err)}`);
          failed = true;
          if (ctx?.signal?.aborted) return text("Cancelled", true);
        }
      }
    }
    const tools = await sessions.reconnectMcpServer(sessionId, requested);
    return text(
      tools.length > 0
        ? `Signed in to "${requested}". Its tools were just added to your tool list and can be called now: ${tools.join(", ")}`
        : `Signed in to "${requested}". Its tools join your tool list within the next step or the next user message.`,
    );
  };

  return {
    id: CORE_MCP_SIGN_IN_TOOL_PROVIDER_ID,
    listTools: (ctx) =>
      signInServers(ctx?.cwd).length > 0 ? [MCP_SIGN_IN_TOOL_DEFINITION] : [],
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== MCP_SIGN_IN_TOOL_NAME) {
        return text(`Unknown tool "${call.name}"`, true);
      }
      return signIn(call.arguments, ctx);
    },
  };
}

export function registerCoreMcpSignInTool(kernel: Kernel): void {
  const exists = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_MCP_SIGN_IN_TOOL_PROVIDER_ID);
  if (!exists) {
    kernel.contributions.add(TOOL_EXTENSION_POINT, createCoreMcpSignInToolProvider(kernel), "core");
  }
}
