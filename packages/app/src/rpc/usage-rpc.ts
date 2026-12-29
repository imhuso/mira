import {
  DEFAULT_USAGE_LIMIT,
  DEFAULT_USAGE_RANGE,
  MAX_USAGE_LIMIT,
  USAGE_RANGES,
  isUsageRange,
  type UsageRange,
} from "@mira/ui-api";
import { RpcParamError, type RpcContext } from "./types.ts";

export function registerUsageRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "usage.overview",
    domain: "usage",
    action: "overview",
    aliases: ["summary"],
    kind: "query",
    description:
      "Return local token and known-cost usage totals across threads for today, 7d, or 30d (by day, project, model, and thread)",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: [...USAGE_RANGES],
          default: DEFAULT_USAGE_RANGE,
          description: "Local calendar range: today, 7d, or 30d",
        },
        limit: {
          type: "integer",
          default: DEFAULT_USAGE_LIMIT,
          description: `Maximum rows returned for each ranking list (1-${MAX_USAGE_LIMIT}, default ${DEFAULT_USAGE_LIMIT})`,
        },
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "range",
        "fromDay",
        "toDay",
        "timezone",
        "completeSinceDay",
        "backfill",
        "totals",
        "days",
        "projects",
        "models",
        "sessions",
      ],
      properties: {
        range: { type: "string", enum: [...USAGE_RANGES] },
        fromDay: { type: "string" },
        toDay: { type: "string" },
        timezone: { type: "string" },
        completeSinceDay: { type: "string" },
        earliestDataDay: { type: "string" },
        backfill: { type: "object" },
        totals: { type: "object" },
        days: { type: "array" },
        projects: { type: "array" },
        models: { type: "array" },
        sessions: { type: "array" },
        limit: { type: "integer" },
        totalProjectCount: { type: "integer" },
        totalModelCount: { type: "integer" },
        totalSessionCount: { type: "integer" },
      },
    },
    handler: (p) => {
      let range: UsageRange = DEFAULT_USAGE_RANGE;
      if (p.range !== undefined) {
        if (!isUsageRange(p.range)) {
          throw new RpcParamError(
            `Parameter "range" must be one of: ${USAGE_RANGES.join(", ")}`,
          );
        }
        range = p.range;
      }

      let limit = DEFAULT_USAGE_LIMIT;
      if (p.limit !== undefined) {
        const raw =
          typeof p.limit === "string" && p.limit.trim() !== ""
            ? Number(p.limit.trim())
            : p.limit;
        if (
          typeof raw !== "number" ||
          !Number.isInteger(raw) ||
          raw < 1 ||
          raw > MAX_USAGE_LIMIT
        ) {
          throw new RpcParamError(
            `Parameter "limit" must be an integer between 1 and ${MAX_USAGE_LIMIT}`,
          );
        }
        limit = raw;
      }

      return ctx.usage.getOverview({ range, limit });
    },
  });
}
