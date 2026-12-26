import {
  isRecord,
  optionalString,
  requireString,
} from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerChannelRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "channel.list",
    domain: "channel",
    action: "list",
    kind: "query",
    description: "List registered messaging channels and their connection status",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.channels.list(),
  });

  ctx.commands.register({
    id: "channel.send",
    domain: "channel",
    action: "send",
    kind: "command",
    description: "Send a message through a registered messaging channel (e.g. Telegram)",
    positionalArgs: ["channelId", "text"],
    inputSchema: {
      type: "object",
      required: ["channelId", "text"],
      properties: {
        channelId: { type: "string", description: "Channel provider ID" },
        text: { type: "string", description: "Message text to send" },
        target: {
          type: "string",
          description: "Optional chat/group/user target ID (uses channel default if omitted)",
        },
        format: {
          type: "string",
          enum: ["plain", "markdown"],
          description: "Optional text format",
        },
        replyTo: { type: "string", description: "Optional message ID to reply to" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const channelId = requireString(p, "channelId");
      const text = requireString(p, "text");
      const target = optionalString(p, "target");
      const rawFormat = optionalString(p, "format");
      if (
        rawFormat !== undefined &&
        rawFormat !== "plain" &&
        rawFormat !== "markdown"
      ) {
        throw new RpcParamError(
          'Parameter "format" must be "plain" or "markdown"',
        );
      }
      const replyTo = optionalString(p, "replyTo");
      const metadata = isRecord(p.metadata) ? p.metadata : undefined;
      return ctx.channels.send(channelId, {
        text,
        ...(target !== undefined ? { target } : {}),
        ...(rawFormat !== undefined ? { format: rawFormat } : {}),
        ...(replyTo !== undefined ? { replyTo } : {}),
        ...(metadata !== undefined ? { metadata } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "channel.messages",
    domain: "channel",
    action: "messages",
    kind: "query",
    description: "List recent inbound and outbound messaging channel records",
    inputSchema: {
      type: "object",
      properties: {
        channelId: {
          type: "string",
          description: "Optional channel ID filter",
        },
        limit: {
          type: "integer",
          description: "Maximum number of messages to return (default 50)",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const channelId = optionalString(p, "channelId");
      let limit: number | undefined;
      if (p.limit !== undefined) {
        const parsed =
          typeof p.limit === "number" ? p.limit : Number(p.limit);
        if (!Number.isInteger(parsed) || parsed <= 0) {
          throw new RpcParamError('Parameter "limit" must be a positive integer');
        }
        limit = parsed;
      }
      return ctx.channels.listMessages({
        ...(channelId !== undefined ? { channelId } : {}),
        ...(limit !== undefined ? { limit } : {}),
      });
    },
  });
}
