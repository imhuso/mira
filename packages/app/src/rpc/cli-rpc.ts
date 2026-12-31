import { CliShimError } from "../cli-shim-service.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerCliRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "cli.status",
    domain: "cli",
    action: "status",
    kind: "query",
    description: "Show whether the terminal `mira` command is installed",
    inputSchema: { type: "object", properties: {} },
    handler: () => ctx.cliShim.getStatus(),
  });

  const wrap = (fn: () => Promise<unknown>) => async () => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof CliShimError) {
        throw new RpcParamError(err.message);
      }
      throw err;
    }
  };

  ctx.commands.register({
    id: "cli.install",
    domain: "cli",
    action: "install",
    kind: "command",
    description: "Install the terminal `mira` command and keep it installed",
    inputSchema: { type: "object", properties: {} },
    handler: wrap(() => ctx.cliShim.install()),
  });

  ctx.commands.register({
    id: "cli.uninstall",
    domain: "cli",
    action: "uninstall",
    kind: "command",
    destructive: true,
    description: "Remove the terminal `mira` command and stop reinstalling it on launch",
    inputSchema: { type: "object", properties: {} },
    handler: wrap(() => ctx.cliShim.uninstall()),
  });
}
