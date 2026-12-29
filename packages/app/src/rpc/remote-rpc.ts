import type { AttentionKind, RemoteScopeTier } from "@mira/ui-api";
import { type BatchDismissKind, isBatchDismissKind } from "../attention/attention-service.ts";
import { AppError } from "../errors.ts";
import { optionalBoolean, optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function optionalIdList(p: Record<string, unknown>, key: string): string[] | undefined {
  const raw = p[key];
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string" || !v.trim())) {
    throw new RpcParamError(`${key} must be an array of non-empty strings`);
  }
  return raw.map((v: string) => v.trim());
}

const VALID_ATTENTION_KINDS: ReadonlySet<string> = new Set([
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

export function registerRemoteRpcCommands(ctx: RpcContext): void {
  // -------------------------------------------------------------------------
  // remote.*
  // -------------------------------------------------------------------------

  ctx.commands.register({
    id: "remote.status",
    domain: "remote",
    action: "status",
    kind: "query",
    description:
      "Show remote WebSocket listener status, bind address, detected Tailscale IP, Core fingerprint, and active device connections",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.devices.getRemoteStatus(),
  });

  ctx.commands.register({
    id: "remote.enable",
    domain: "remote",
    action: "enable",
    kind: "command",
    destructive: true,
    description:
      "Enable the remote WebSocket listener on the configured Tailscale or private network bind address",
    inputSchema: {
      type: "object",
      properties: {
        bind: {
          type: "string",
          description: 'Optional bind IP or "auto" (detect Tailscale 100.64.0.0/10)',
        },
        port: {
          type: "integer",
          description: "Optional remote TCP port (default: 43192)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const bind = optionalString(p, "bind");
      const rawPort = p.port;
      const port =
        typeof rawPort === "number"
          ? rawPort
          : typeof rawPort === "string" && rawPort.trim()
            ? Number(rawPort)
            : undefined;
      return ctx.devices.updateRemoteConfig({
        enabled: true,
        ...(bind !== undefined ? { bind } : {}),
        ...(port !== undefined ? { port } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "remote.disable",
    domain: "remote",
    action: "disable",
    kind: "command",
    destructive: true,
    description:
      "Disable the remote WebSocket listener and disconnect active remote sessions",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.devices.updateRemoteConfig({ enabled: false }),
  });

  ctx.commands.register({
    id: "remote.set",
    domain: "remote",
    action: "set",
    kind: "command",
    description:
      'Configure remote listener bind address ("auto" or Tailscale/private IP), port, or command scope tier ("operate" | "full")',
    inputSchema: {
      type: "object",
      properties: {
        bind: {
          type: "string",
          description: 'Bind IP literal or "auto" (rejects 0.0.0.0 and public IPs)',
        },
        port: {
          type: "integer",
          description: "Remote listener port (default: 43192)",
        },
        scopes: {
          type: "string",
          enum: ["operate", "browser-control", "full"],
          description:
            'Remote command allowlist tier ("operate" default | "browser-control" | "full")',
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const bind = optionalString(p, "bind");
      const rawPort = p.port;
      const port =
        typeof rawPort === "number"
          ? rawPort
          : typeof rawPort === "string" && rawPort.trim()
            ? Number(rawPort)
            : undefined;
      const scopesRaw = optionalString(p, "scopes");
      if (
        scopesRaw !== undefined &&
        scopesRaw !== "operate" &&
        scopesRaw !== "browser-control" &&
        scopesRaw !== "full"
      ) {
        throw new RpcParamError(
          `Invalid "scopes" "${scopesRaw}": expected "operate" | "browser-control" | "full"`,
        );
      }
      if (bind === undefined && port === undefined && scopesRaw === undefined) {
        throw new RpcParamError(
          "Provide at least one of --bind, --port, or --scopes",
        );
      }
      return ctx.devices.updateRemoteConfig({
        ...(bind !== undefined ? { bind } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(scopesRaw !== undefined
          ? { scopes: scopesRaw as RemoteScopeTier }
          : {}),
      });
    },
  });

  // -------------------------------------------------------------------------
  // device.*
  // -------------------------------------------------------------------------

  ctx.commands.register({
    id: "device.pair.begin",
    domain: "device",
    action: "pair.begin",
    kind: "command",
    description:
      "Generate a 10-minute single-use device pairing code and QR payload (mira-pair://<ip>:<port>?code=...&fp=...)",
    inputSchema: {
      type: "object",
      properties: {
        host: {
          type: "string",
          description: "Optional explicit numeric IP override for the pairing QR",
        },
        port: {
          type: "integer",
          description: "Optional explicit port override for the pairing QR",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const host = optionalString(p, "host");
      const rawPort = p.port;
      const port =
        typeof rawPort === "number"
          ? rawPort
          : typeof rawPort === "string" && rawPort.trim()
            ? Number(rawPort)
            : undefined;
      return ctx.devices.beginPairing({
        ...(host ? { host } : {}),
        ...(port !== undefined ? { port } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "device.pair.complete",
    domain: "device",
    action: "pair.complete",
    kind: "command",
    description:
      "Exchange a single-use pairing code for a long-lived device bearer token",
    positionalArgs: ["code", "name"],
    inputSchema: {
      type: "object",
      required: ["code", "name"],
      properties: {
        code: { type: "string", description: "Single-use pairing code" },
        name: { type: "string", description: "Human-readable device name" },
        platform: {
          type: "string",
          enum: ["ios", "macos", "cli", "other"],
          description: "Client platform",
        },
        pushToken: {
          type: "string",
          description: "Optional APNs device push token hex",
        },
        apnsEnv: {
          type: "string",
          enum: ["production", "sandbox"],
          description: "Optional APNs environment",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const code = requireString(p, "code");
      const name = requireString(p, "name");
      const platform = optionalString(p, "platform");
      const pushToken = optionalString(p, "pushToken");
      const apnsEnv = optionalString(p, "apnsEnv");
      return ctx.devices.completePairing({
        code,
        name,
        ...(platform ? { platform } : {}),
        ...(pushToken ? { pushToken } : {}),
        ...(apnsEnv ? { apnsEnv } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "device.list",
    domain: "device",
    action: "list",
    kind: "query",
    description: "List paired remote devices and their online/last-seen status",
    inputSchema: {
      type: "object",
      properties: {
        includeRevoked: {
          type: "boolean",
          description: "Also include revoked devices (default: false)",
          default: false,
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const includeRevoked =
        optionalBoolean(p, "includeRevoked") === true ||
        p["include-revoked"] === true;
      return ctx.devices.listDevices({ includeRevoked });
    },
  });

  ctx.commands.register({
    id: "device.revoke",
    domain: "device",
    action: "revoke",
    kind: "command",
    description:
      "Revoke a paired device's bearer token and terminate its active remote connections",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Target device ID" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id");
      return ctx.devices.revokeDevice(id);
    },
  });

  ctx.commands.register({
    id: "device.rename",
    domain: "device",
    action: "rename",
    kind: "command",
    description: "Rename a paired device",
    positionalArgs: ["id", "name"],
    inputSchema: {
      type: "object",
      required: ["id", "name"],
      properties: {
        id: { type: "string", description: "Target device ID" },
        name: { type: "string", description: "New device display name" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id");
      const name = requireString(p, "name");
      return ctx.devices.renameDevice(id, name);
    },
  });

  ctx.commands.register({
    id: "device.registerPush",
    domain: "device",
    action: "registerPush",
    kind: "command",
    description:
      "Update the APNs push token for the currently authenticated remote device (or an explicit deviceId from local CLI)",
    inputSchema: {
      type: "object",
      properties: {
        deviceId: {
          type: "string",
          description: "Target device ID (local callers only)",
        },
        pushToken: {
          type: "string",
          description: "APNs device push token hex (empty string clears token)",
        },
        apnsEnv: {
          type: "string",
          enum: ["production", "sandbox"],
          description: "APNs environment",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p, caller) => {
      const targetId =
        caller && caller.kind === "remote"
          ? caller.deviceId
          : optionalString(p, "deviceId");
      if (!targetId) {
        throw new AppError(
          "DEVICE_NOT_FOUND",
          -32602,
          'Missing target device ID (pass "deviceId" when calling locally).',
        );
      }
      const pushToken =
        typeof p.pushToken === "string" ? p.pushToken : null;
      const apnsEnv = optionalString(p, "apnsEnv");
      return ctx.devices.registerPushToken(targetId, {
        pushToken,
        ...(apnsEnv ? { apnsEnv } : {}),
      });
    },
  });

  // -------------------------------------------------------------------------
  // attention.*
  // -------------------------------------------------------------------------

  ctx.commands.register({
    id: "attention.list",
    domain: "attention",
    action: "list",
    kind: "query",
    description:
      "List unified pending attention items (approvals, asks, unattended blockers, failed or stalled sessions, automation errors, subagent attention) with executable command actions",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: [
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
          ],
          description: "Optional attention item kind filter",
        },
        sessionId: {
          type: "string",
          description: "Optional session ID filter",
        },
        projectId: {
          type: "string",
          description: "Optional project storage ID filter",
        },
      },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const kindRaw = optionalString(p, "kind");
      if (kindRaw && !VALID_ATTENTION_KINDS.has(kindRaw)) {
        throw new RpcParamError(`Invalid attention kind "${kindRaw}"`);
      }
      const sessionId = optionalString(p, "sessionId");
      const projectId = optionalString(p, "projectId");
      return ctx.attention.list({
        ...(kindRaw ? { kind: kindRaw as AttentionKind } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(projectId ? { projectId } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "attention.dismiss",
    domain: "attention",
    action: "dismiss",
    kind: "command",
    description:
      "Dismiss a non-blocking pending attention item (failed or stalled session, automation error, subagent failure, or secretary report)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: { type: "string", description: "Attention item ID" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const id = requireString(p, "id");
      return ctx.attention.dismiss(id);
    },
  });

  ctx.commands.register({
    id: "attention.dismissMany",
    domain: "attention",
    action: "dismissMany",
    kind: "command",
    description:
      "Dismiss informational attention items (failed sessions, automation errors) in bulk by kind or ids; blocking items are never affected. Returns dismissed ids for attention.restore",
    inputSchema: {
      type: "object",
      properties: {
        kind: {
          type: "string",
          enum: ["failed", "automation-error", "alert"],
          description: "Dismiss every current item of this kind",
        },
        ids: {
          type: "array",
          items: { type: "string" },
          description: "Dismiss only these item ids",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const kindRaw = optionalString(p, "kind");
      let kind: BatchDismissKind | undefined;
      if (kindRaw) {
        if (!isBatchDismissKind(kindRaw)) {
          throw new RpcParamError(`Attention kind "${kindRaw}" cannot be dismissed in bulk`);
        }
        kind = kindRaw;
      }
      const ids = optionalIdList(p, "ids");
      if (!kind && !ids) throw new RpcParamError("Either kind or ids is required");
      return ctx.attention.dismissMany({
        ...(kind ? { kind } : {}),
        ...(ids ? { ids } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "attention.restore",
    domain: "attention",
    action: "restore",
    kind: "command",
    description: "Undo dismissal of attention items; they reappear if still pending",
    inputSchema: {
      type: "object",
      required: ["ids"],
      properties: {
        ids: { type: "array", items: { type: "string" }, description: "Dismissed item ids" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const ids = optionalIdList(p, "ids");
      if (!ids || ids.length === 0) throw new RpcParamError("ids is required");
      return ctx.attention.restore(ids);
    },
  });
}
