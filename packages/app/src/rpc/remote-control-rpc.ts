import type { AttentionKind, RemoteControlApprovalPolicy } from "@mira/ui-api";
import { AppError } from "../errors.ts";
import { isRecord, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const VALID_CARD_KINDS: ReadonlySet<string> = new Set([
  "approval",
  "ask",
  "unattended-blocker",
  "failed",
  "stalled",
  "automation-error",
  "agent-attention",
  "secretary-report",
  "outcome",
  "alert",
]);

function parseCardKindsInput(raw: unknown): readonly AttentionKind[] {
  const list: string[] = Array.isArray(raw)
    ? raw.map((x) => String(x).trim()).filter(Boolean)
    : typeof raw === "string"
      ? raw
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean)
      : [];
  for (const item of list) {
    if (!VALID_CARD_KINDS.has(item)) {
      throw new AppError(
        "INVALID_CONFIG_VALUE",
        -32602,
        `Invalid card kind "${item}"`,
      );
    }
  }
  return list as readonly AttentionKind[];
}

export function registerRemoteControlRpcCommands(ctx: RpcContext): void {
  const requireService = () => {
    if (!ctx.remoteControl) {
      throw new AppError(
        "REMOTE_UNAVAILABLE",
        -32601,
        "RemoteControlService is not available in this Core instance",
      );
    }
    return ctx.remoteControl;
  };

  ctx.commands.register({
    id: "remoteControl.status",
    domain: "remoteControl",
    action: "status",
    kind: "query",
    description:
      "Get IM bidirectional remote control bindings, connection health, and push reachability",
    inputSchema: {
      type: "object",
      properties: {},
    },
    handler: () => requireService().status(),
  });

  ctx.commands.register({
    id: "remoteControl.bind",
    domain: "remoteControl",
    action: "bind",
    kind: "command",
    description:
      "Begin or poll IM remote control binding (one-time code or QR scan)",
    positionalArgs: ["channel"],
    inputSchema: {
      type: "object",
      required: ["channel"],
      properties: {
        channel: {
          type: "string",
          description: "Channel ID to bind (e.g. telegram or weixin)",
        },
        loginId: {
          type: "string",
          description: "Optional active QR login session ID to poll once",
        },
        autoPoll: {
          type: "boolean",
          description: "Start background QR confirmation polling (default true)",
        },
      },
    },
    handler: (params) => {
      if (!isRecord(params)) {
        throw new RpcParamError("Params must be an object");
      }
      const channel = requireString(params, "channel");
      const loginId =
        typeof params.loginId === "string" && params.loginId.trim().length > 0
          ? params.loginId.trim()
          : undefined;
      const autoPoll =
        typeof params.autoPoll === "boolean" ? params.autoPoll : undefined;
      return requireService().bind({
        channel,
        ...(loginId ? { loginId } : {}),
        ...(autoPoll !== undefined ? { autoPoll } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "remoteControl.unbind",
    domain: "remoteControl",
    action: "unbind",
    kind: "command",
    description: "Unbind the private chat for an IM remote control channel",
    positionalArgs: ["channel"],
    inputSchema: {
      type: "object",
      required: ["channel"],
      properties: {
        channel: {
          type: "string",
          description: "Channel ID to unbind",
        },
        logout: {
          type: "boolean",
          description: "Also clear QR login credentials when supported (default true)",
        },
      },
    },
    handler: (params) => {
      if (!isRecord(params)) {
        throw new RpcParamError("Params must be an object");
      }
      const channel = requireString(params, "channel");
      const logout =
        typeof params.logout === "boolean" ? params.logout : undefined;
      return requireService().unbind({
        channel,
        ...(logout !== undefined ? { logout } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "remoteControl.set",
    domain: "remoteControl",
    action: "set",
    kind: "command",
    description:
      "Configure remote approval policy (on|off) and pushed attention card kinds",
    inputSchema: {
      type: "object",
      properties: {
        approvalRemote: {
          type: "string",
          enum: ["on", "off"],
          description: "Enable single-use low-risk approvals over IM (on|off)",
        },
        cardKinds: {
          type: "string",
          description: "Comma-separated or JSON array of attention card kinds",
        },
      },
    },
    handler: (params) => {
      const obj = isRecord(params) ? params : {};
      const approvalRemote =
        typeof obj.approvalRemote === "string"
          ? (obj.approvalRemote.trim() as RemoteControlApprovalPolicy)
          : typeof obj.approvalRemote === "boolean"
            ? obj.approvalRemote
              ? "on"
              : "off"
            : undefined;
      const cardKinds =
        obj.cardKinds !== undefined
          ? parseCardKindsInput(obj.cardKinds)
          : undefined;
      return requireService().setConfig({
        ...(approvalRemote !== undefined ? { approvalRemote } : {}),
        ...(cardKinds !== undefined ? { cardKinds } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "remoteControl.test",
    domain: "remoteControl",
    action: "test",
    kind: "command",
    description: "Send a test card to a bound IM remote control channel",
    positionalArgs: ["channel"],
    inputSchema: {
      type: "object",
      required: ["channel"],
      properties: {
        channel: {
          type: "string",
          description: "Bound channel ID (e.g. telegram or weixin)",
        },
      },
    },
    handler: (params) => {
      if (!isRecord(params)) {
        throw new RpcParamError("Params must be an object");
      }
      const channel = requireString(params, "channel");
      return requireService().sendTestCard({ channel });
    },
  });

  const topicCommands = [
    {
      id: "remoteControl.topics.get",
      action: "topics.get",
      kind: "query",
      description: "Show the topic mapping (decision / secretary / activity) of a bound IM channel",
      run: (channel: string) => requireService().getTopics({ channel }),
    },
    {
      id: "remoteControl.topics.sync",
      action: "topics.sync",
      kind: "command",
      description: "Create or rebuild the decision / secretary / activity topics of a bound IM channel",
      run: (channel: string) => requireService().syncTopics({ channel }),
    },
  ] as const;
  for (const cmd of topicCommands) {
    ctx.commands.register({
      id: cmd.id,
      domain: "remoteControl",
      action: cmd.action,
      kind: cmd.kind,
      description: cmd.description,
      positionalArgs: ["channel"],
      inputSchema: {
        type: "object",
        required: ["channel"],
        properties: {
          channel: {
            type: "string",
            description: "Bound channel ID (e.g. telegram)",
          },
        },
      },
      handler: (params) => {
        if (!isRecord(params)) {
          throw new RpcParamError("Params must be an object");
        }
        return cmd.run(requireString(params, "channel"));
      },
    });
  }
}
