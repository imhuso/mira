import { DaemonError } from "../daemon/daemon-service.ts";
import { isRecord } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function wrapDaemonCall<T>(fn: () => Promise<T>): () => Promise<T> {
  return async () => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DaemonError) {
        throw new RpcParamError(err.message);
      }
      throw err;
    }
  };
}

export function registerDaemonRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "daemon.status",
    domain: "daemon",
    action: "status",
    kind: "query",
    description:
      "Show background Core service status, hosting mode, PID, version, and log path",
    inputSchema: { type: "object", properties: {} },
    handler: () => ctx.daemon.getStatus(),
  });

  ctx.commands.register({
    id: "daemon.install",
    domain: "daemon",
    action: "install",
    kind: "command",
    description:
      "Install and start the resident background service so Mira Core stays online after closing the app or rebooting",
    inputSchema: { type: "object", properties: {} },
    handler: wrapDaemonCall(() => ctx.daemon.install()),
  });

  ctx.commands.register({
    id: "daemon.uninstall",
    domain: "daemon",
    action: "uninstall",
    kind: "command",
    destructive: true,
    description:
      "Uninstall the resident background service and return to app-hosted sidecar mode",
    inputSchema: { type: "object", properties: {} },
    handler: wrapDaemonCall(() => ctx.daemon.uninstall()),
  });

  ctx.commands.register({
    id: "daemon.restart",
    domain: "daemon",
    action: "restart",
    kind: "command",
    destructive: true,
    description:
      "Restart the background Core service (pass --when-idle to wait for running sessions to finish first)",
    inputSchema: {
      type: "object",
      properties: {
        whenIdle: {
          type: "boolean",
          description:
            "Wait for all running sessions and queued prompts to become idle before restarting",
        },
        timeoutMs: {
          type: "integer",
          description:
            "Maximum time in milliseconds to wait for sessions to become idle (defaults to 1800000)",
        },
      },
    },
    handler: async (raw) => {
      const p = isRecord(raw) ? raw : {};
      if (p.whenIdle !== undefined && typeof p.whenIdle !== "boolean") {
        throw new RpcParamError('Parameter "whenIdle" must be a boolean');
      }
      if (
        p.timeoutMs !== undefined &&
        (typeof p.timeoutMs !== "number" ||
          !Number.isInteger(p.timeoutMs) ||
          p.timeoutMs <= 0)
      ) {
        throw new RpcParamError(
          'Parameter "timeoutMs" must be a positive integer',
        );
      }
      return wrapDaemonCall(() =>
        ctx.daemon.restart({
          ...(typeof p.whenIdle === "boolean" ? { whenIdle: p.whenIdle } : {}),
          ...(typeof p.timeoutMs === "number"
            ? { timeoutMs: p.timeoutMs }
            : {}),
        }),
      )();
    },
  });

  ctx.commands.register({
    id: "daemon.versions",
    domain: "daemon",
    action: "versions",
    kind: "query",
    description:
      "List installed Core binary versions (marking current and previous) and prune older releases",
    inputSchema: { type: "object", properties: {} },
    handler: () => ctx.daemon.listVersions(),
  });

  ctx.commands.register({
    id: "daemon.upgrade",
    domain: "daemon",
    action: "upgrade",
    kind: "command",
    description:
      "Stage, self-check, wait for idle, and atomically switch the background Core service to a new binary or Mira.app bundle",
    inputSchema: {
      type: "object",
      required: ["from"],
      properties: {
        from: {
          type: "string",
          format: "local-path",
          description:
            "Path to the new mira-core executable or Mira.app bundle directory",
        },
        waitIdle: {
          type: "boolean",
          description:
            "Wait for running sessions to finish before cutting over (default true; pass --no-wait-idle to switch immediately)",
        },
        timeoutMs: {
          type: "integer",
          description:
            "Maximum time in milliseconds for each wait before switching anyway: first for commands running over 30 seconds (defaults to 1800000), then for running turns (defaults to 10000); interrupted turns resume afterwards",
        },
        confirmSeconds: {
          type: "integer",
          description:
            "Seconds the upgraded Core must stay healthy before confirming the upgrade (defaults to 60)",
        },
      },
    },
    handler: async (raw) => {
      const p = isRecord(raw) ? raw : {};
      if (typeof p.from !== "string" || p.from.trim().length === 0) {
        throw new RpcParamError('Parameter "from" must be a non-empty path');
      }
      if (p.waitIdle !== undefined && typeof p.waitIdle !== "boolean") {
        throw new RpcParamError('Parameter "waitIdle" must be a boolean');
      }
      if (
        p.timeoutMs !== undefined &&
        (typeof p.timeoutMs !== "number" ||
          !Number.isInteger(p.timeoutMs) ||
          p.timeoutMs <= 0)
      ) {
        throw new RpcParamError(
          'Parameter "timeoutMs" must be a positive integer',
        );
      }
      if (
        p.confirmSeconds !== undefined &&
        (typeof p.confirmSeconds !== "number" ||
          !Number.isInteger(p.confirmSeconds) ||
          p.confirmSeconds <= 0)
      ) {
        throw new RpcParamError(
          'Parameter "confirmSeconds" must be a positive integer',
        );
      }
      return wrapDaemonCall(() =>
        ctx.daemon.upgrade({
          from: p.from as string,
          ...(typeof p.waitIdle === "boolean" ? { waitIdle: p.waitIdle } : {}),
          ...(typeof p.timeoutMs === "number"
            ? { timeoutMs: p.timeoutMs }
            : {}),
          ...(typeof p.confirmSeconds === "number"
            ? { confirmSeconds: p.confirmSeconds }
            : {}),
        }),
      )();
    },
  });

  ctx.commands.register({
    id: "daemon.rollback",
    domain: "daemon",
    action: "rollback",
    kind: "command",
    destructive: true,
    description:
      "Atomically roll the background Core service back to the previous stored version and restart",
    inputSchema: { type: "object", properties: {} },
    handler: wrapDaemonCall(() => ctx.daemon.rollback()),
  });
}
