import { optionalString, parseOptionalCwd, requireString } from "./params.ts";
import type { RpcContext } from "./types.ts";

export function registerBriefingRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "briefing.get",
    domain: "briefing",
    action: "get",
    kind: "query",
    description:
      "Show the away briefing: completed, merged, PR-open sessions, pending decisions and decisions made",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => ctx.unattended.getBriefing(),
  });

  ctx.commands.register({
    id: "briefing.resolve",
    domain: "briefing",
    action: "resolve",
    kind: "command",
    description:
      "Decide a pending briefing item: resumes its session and learns the choice as a habit",
    positionalArgs: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "choice"],
      properties: {
        id: { type: "string", description: "Blocker code (B1) or ledger entry ID" },
        choice: { type: "string", description: "The owner's decision" },
        note: { type: "string", description: "Optional extra instruction" },
        repoRoot: { type: "string", format: "local-path", description: "Optional project directory" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const note = optionalString(p, "note")?.trim();
      const repoRoot = parseOptionalCwd(p.repoRoot);
      return ctx.unattended.resolveBriefing({
        id: requireString(p, "id"),
        choice: requireString(p, "choice"),
        ...(note ? { note } : {}),
        ...(repoRoot ? { repoRoot } : {}),
      });
    },
  });
}
