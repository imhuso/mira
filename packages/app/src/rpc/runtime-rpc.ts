import { requireString } from "./params.ts";
import type { RpcContext } from "./types.ts";

export function registerRuntimeRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "runtime.list",
    domain: "runtime",
    action: "list",
    kind: "query",
    description:
      "List registered agent runtimes with source, state, version, and capabilities",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "array" },
    handler: () => ctx.runtimes.listDescriptors(),
  });

  ctx.commands.register({
    id: "runtime.set",
    domain: "runtime",
    action: "set",
    kind: "command",
    description:
      "Set the global default agent runtime for newly started sessions",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Registered runtime ID (from `mira runtime list`)",
        },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const runtime = await ctx.runtimes.setGlobalRuntime(id);
      return { ok: true, runtime };
    },
  });

  ctx.commands.register({
    id: "runtime.restart",
    domain: "runtime",
    action: "restart",
    kind: "command",
    destructive: true,
    description:
      "Restart a runtime adapter's background daemon (if supported)",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      properties: {
        id: {
          type: "string",
          description:
            "Target runtime ID (defaults to the active global runtime)",
        },
      },
    },
    handler: (p) => {
      const id =
        typeof p.id === "string" && p.id.trim().length > 0
          ? p.id.trim()
          : undefined;
      return ctx.runtimes.restart(id);
    },
  });

  ctx.commands.register({
    id: "runtime.install",
    domain: "runtime",
    action: "install",
    kind: "command",
    description:
      "Download, verify, and install (or update) a managed runtime binary",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Target runtime ID (from `mira runtime list`)",
        },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      return ctx.runtimes.install(id);
    },
  });

  ctx.commands.register({
    id: "runtime.uninstall",
    domain: "runtime",
    action: "uninstall",
    kind: "command",
    description:
      "Remove a managed runtime's binaries while preserving its session data",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Target runtime ID (from `mira runtime list`)",
        },
        force: {
          type: "boolean",
          description:
            "Proceed even if existing sessions belong to this runtime",
        },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const force = p.force === true;
      return ctx.runtimes.uninstall(id, { force });
    },
  });

  ctx.commands.register({
    id: "runtime.path.set",
    domain: "runtime",
    action: "path.set",
    kind: "command",
    description:
      "Set a custom executable path for a runtime (switches to external source; omit or pass empty string to restore managed)",
    positionalArgs: ["id", "path"],
    inputSchema: {
      type: "object",
      required: ["id"],
      properties: {
        id: {
          type: "string",
          description: "Target runtime ID (from `mira runtime list`)",
        },
        path: {
          type: "string",
          format: "local-path",
          description:
            "Absolute path to custom executable (omit or pass empty string to restore managed)",
        },
      },
    },
    handler: async (p) => {
      const id = requireString(p, "id");
      const customPath = typeof p.path === "string" ? p.path : undefined;
      return ctx.runtimes.setCustomPath(id, customPath);
    },
  });
}
