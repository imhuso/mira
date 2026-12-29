import type { UpdateChannel } from "@mira/ui-api";
import { AppError } from "../errors.ts";
import { UpdateError } from "../update/release-feed.ts";
import { optionalBoolean, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const UPDATE_CHANNELS: readonly UpdateChannel[] = ["stable", "beta"];

async function wrapUpdateCall<T>(fn: () => T | Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof UpdateError) {
      throw new AppError("UPDATE_FAILED", -32000, err.message, { reason: err.code });
    }
    throw err;
  }
}

export function registerUpdateRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "update.status",
    domain: "update",
    action: "status",
    kind: "query",
    description: "Show the running version, update channel, and the state of any update",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.update.getStatus(),
  });

  ctx.commands.register({
    id: "update.check",
    domain: "update",
    action: "check",
    kind: "command",
    description: "Look for a new version on the selected update channel",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => wrapUpdateCall(() => ctx.update.check()),
  });

  ctx.commands.register({
    id: "update.install",
    domain: "update",
    action: "install",
    kind: "command",
    destructive: true,
    description:
      "Download, verify, and install the version found on the selected channel (pass --wait to return when it is installed)",
    inputSchema: {
      type: "object",
      properties: {
        wait: {
          type: "boolean",
          description: "Return only after the update is installed or has failed",
        },
        allowDowngrade: {
          type: "boolean",
          description: "Confirm installing a version older than the running one",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const wait = optionalBoolean(p, "wait");
      const allowDowngrade = optionalBoolean(p, "allowDowngrade");
      return wrapUpdateCall(() =>
        ctx.update.install({
          ...(wait !== undefined ? { wait } : {}),
          ...(allowDowngrade !== undefined ? { allowDowngrade } : {}),
        }),
      );
    },
  });

  ctx.commands.register({
    id: "update.switchNow",
    domain: "update",
    action: "switchNow",
    kind: "command",
    destructive: true,
    description:
      "Switch to the update being installed without waiting for running tasks, which are interrupted",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.update.switchNow(),
  });

  ctx.commands.register({
    id: "update.channel",
    domain: "update",
    action: "channel",
    kind: "command",
    description: "Choose which releases to receive: stable, or beta (the newest of beta and stable)",
    positionalArgs: ["channel"],
    inputSchema: {
      type: "object",
      required: ["channel"],
      properties: {
        channel: { type: "string", enum: [...UPDATE_CHANNELS], description: "stable | beta" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const channel = requireString(p, "channel") as UpdateChannel;
      if (!UPDATE_CHANNELS.includes(channel)) {
        throw new RpcParamError(`Invalid "channel": expected one of ${UPDATE_CHANNELS.join(", ")}`);
      }
      return wrapUpdateCall(() => ctx.update.setChannel(channel));
    },
  });

  ctx.commands.register({
    id: "update.autoCheck",
    domain: "update",
    action: "autoCheck",
    kind: "command",
    description: "Turn the automatic check for a new version on or off (daily, hourly on the beta channel); it notifies and never installs",
    positionalArgs: ["enabled"],
    inputSchema: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: { type: "boolean", description: "true | false" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const enabled = optionalBoolean(p, "enabled");
      if (enabled === undefined) throw new RpcParamError('Missing "enabled": expected true or false');
      return wrapUpdateCall(() => ctx.update.setAutoCheck(enabled));
    },
  });
}
