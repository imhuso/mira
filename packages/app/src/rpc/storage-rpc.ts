import type { StoragePolicyPatch } from "../storage/index.ts";
import { isRecord, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function parseOptionalBoolean(raw: unknown, name: string): boolean | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const norm = raw.trim().toLowerCase();
    if (norm === "true" || norm === "on" || norm === "1") return true;
    if (norm === "false" || norm === "off" || norm === "0") return false;
  }
  throw new RpcParamError(`Parameter "${name}" must be a boolean`);
}

function parseOptionalIntRange(
  raw: unknown,
  name: string,
  min: number,
  max: number,
): number | undefined {
  if (raw === undefined) return undefined;
  const num =
    typeof raw === "string" && raw.trim() !== "" ? Number(raw.trim()) : raw;
  if (
    typeof num !== "number" ||
    !Number.isInteger(num) ||
    num < min ||
    num > max
  ) {
    throw new RpcParamError(
      `Parameter "${name}" must be an integer between ${min} and ${max}`,
    );
  }
  return num;
}

function parseOptionalString(raw: unknown, name: string): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string") {
    throw new RpcParamError(`Parameter "${name}" must be a string`);
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function parseCategoriesParam(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    const out: string[] = [];
    for (const item of raw) {
      if (typeof item !== "string" || !item.trim()) {
        throw new RpcParamError(
          'Parameter "categories" must be an array of non-empty category IDs',
        );
      }
      out.push(item.trim());
    }
    if (out.length === 0) {
      throw new RpcParamError(
        'Parameter "categories" must be a non-empty list of category IDs',
      );
    }
    return out;
  }
  if (typeof raw === "string" && raw.trim().length > 0) {
    const parts = raw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    if (parts.length > 0) return parts;
  }
  throw new RpcParamError(
    'Missing or invalid parameter "categories": expected a non-empty array of category IDs',
  );
}

function parsePolicyRulePatch(
  raw: unknown,
  name: string,
): { readonly enabled?: boolean; readonly days?: number } | undefined {
  if (raw === undefined) return undefined;
  let obj: unknown = raw;
  if (typeof raw === "string") {
    try {
      obj = JSON.parse(raw);
    } catch {
      throw new RpcParamError(
        `Parameter "${name}" must be an object with optional { enabled, days }`,
      );
    }
  }
  if (!isRecord(obj)) {
    throw new RpcParamError(
      `Parameter "${name}" must be an object with optional { enabled, days }`,
    );
  }
  const enabled = parseOptionalBoolean(obj.enabled, `${name}.enabled`);
  const days = parseOptionalIntRange(obj.days, `${name}.days`, 1, 3650);
  if (enabled === undefined && days === undefined) {
    throw new RpcParamError(
      `Parameter "${name}" must specify at least one of "enabled" or "days"`,
    );
  }
  return {
    ...(enabled !== undefined ? { enabled } : {}),
    ...(days !== undefined ? { days } : {}),
  };
}

export function registerStorageRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "storage.overview",
    domain: "storage",
    action: "overview",
    aliases: ["status", "usage"],
    kind: "query",
    description:
      "Return the cached storage usage overview immediately and scan in the background when needed or when refresh=true",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description: "Start a fresh background scan immediately",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const refresh = parseOptionalBoolean(p.refresh, "refresh");
      return ctx.storage.getOverview({ refresh });
    },
  });

  ctx.commands.register({
    id: "storage.preview",
    domain: "storage",
    action: "preview",
    kind: "query",
    description:
      "Preview what would be cleaned and what would be kept for the selected categories without mutating anything",
    inputSchema: {
      type: "object",
      required: ["categories"],
      properties: {
        categories: {
          type: "array",
          items: { type: "string" },
          description:
            "Category IDs to preview (e.g. worktrees.unused, browser.cache, tmp.files)",
        },
        olderThanDays: {
          type: "integer",
          description:
            "Minimum age in days for age-based categories (default: 30)",
        },
        invokerSessionId: {
          type: "string",
          description: "Invoker session ID when called from an agent shell",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p, caller) => {
      const categories = parseCategoriesParam(p.categories);
      const olderThanDays = parseOptionalIntRange(
        p.olderThanDays,
        "olderThanDays",
        0,
        3650,
      );
      const invokerSessionId = parseOptionalString(
        p.invokerSessionId,
        "invokerSessionId",
      );
      return ctx.storage.preview({
        categories,
        olderThanDays,
        caller,
        invokerSessionId,
      });
    },
  });

  ctx.commands.register({
    id: "storage.clean",
    domain: "storage",
    action: "clean",
    kind: "command",
    positionalArgs: ["planId"],
    description:
      "Execute a storage cleanup plan produced by storage.preview; permanent content categories require confirmation in the Mira app",
    inputSchema: {
      type: "object",
      required: ["planId"],
      properties: {
        planId: {
          type: "string",
          description: "Plan ID returned by storage.preview",
        },
        confirmPermanent: {
          type: "boolean",
          description:
            "Required to be true from an interactive Mira app surface when cleaning permanent content categories",
        },
        invokerSessionId: {
          type: "string",
          description: "Invoker session ID when called from an agent shell",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p, caller) => {
      const planId = requireString(p, "planId");
      const confirmPermanent = parseOptionalBoolean(
        p.confirmPermanent,
        "confirmPermanent",
      );
      const invokerSessionId = parseOptionalString(
        p.invokerSessionId,
        "invokerSessionId",
      );
      return ctx.storage.startClean({
        planId,
        confirmPermanent,
        caller,
        invokerSessionId,
      });
    },
  });

  ctx.commands.register({
    id: "storage.confirm",
    domain: "storage",
    action: "confirm",
    kind: "command",
    positionalArgs: ["runId"],
    description:
      "Approve an awaiting_confirmation permanent storage cleanup run (interactive Mira desktop or mobile UI only)",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "Run ID in awaiting_confirmation state",
        },
        invokerSessionId: {
          type: "string",
          description: "Invoker session ID when called from an agent shell",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p, caller) => {
      const runId = requireString(p, "runId");
      const invokerSessionId = parseOptionalString(
        p.invokerSessionId,
        "invokerSessionId",
      );
      return ctx.storage.confirmRun({
        runId,
        caller,
        invokerSessionId,
      });
    },
  });

  ctx.commands.register({
    id: "storage.cancel",
    domain: "storage",
    action: "cancel",
    kind: "command",
    positionalArgs: ["runId"],
    description: "Cancel a running or awaiting_confirmation storage cleanup run",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "Run ID to cancel",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const runId = requireString(p, "runId");
      return ctx.storage.cancelRun(runId);
    },
  });

  ctx.commands.register({
    id: "storage.run",
    domain: "storage",
    action: "run",
    kind: "query",
    positionalArgs: ["runId"],
    description: "Inspect the current state and progress of a storage cleanup run",
    inputSchema: {
      type: "object",
      required: ["runId"],
      properties: {
        runId: {
          type: "string",
          description: "Run ID to inspect",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const runId = requireString(p, "runId");
      return ctx.storage.getRun(runId);
    },
  });

  ctx.commands.register({
    id: "storage.history",
    domain: "storage",
    action: "history",
    kind: "query",
    description:
      "List recent manual, automatic, and compaction storage cleanup runs (up to 50)",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "integer",
          description: "Maximum number of runs to return (1-50, default: 50)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const limit = parseOptionalIntRange(p.limit, "limit", 1, 50);
      return ctx.storage.getHistory({ limit });
    },
  });

  ctx.commands.register({
    id: "storage.policy.get",
    domain: "storage",
    action: "policy.get",
    kind: "query",
    description:
      "Return the automatic cleanup retention policy, defaults, fixed rules, and worktree retention settings",
    inputSchema: {
      type: "object",
      properties: {},
    },
    outputSchema: { type: "object" },
    handler: () => ctx.storage.getPolicy(),
  });

  ctx.commands.register({
    id: "storage.policy.set",
    domain: "storage",
    action: "policy.set",
    kind: "command",
    description:
      "Update automatic cleanup retention rules (enabling deletion or shortening retention requires interactive Mira desktop or mobile UI)",
    inputSchema: {
      type: "object",
      properties: {
        subagentSessions: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            days: { type: "integer", description: "1-3650" },
          },
          description: "Retention rule for finished subagent sessions",
        },
        subagentTranscripts: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            days: { type: "integer", description: "1-3650" },
          },
          description: "Retention rule for archived subagent transcripts",
        },
        archivedTranscripts: {
          type: "object",
          properties: {
            enabled: { type: "boolean" },
            days: { type: "integer", description: "1-3650" },
          },
          description: "Retention rule for archived root session transcripts",
        },
        invokerSessionId: {
          type: "string",
          description: "Invoker session ID when called from an agent shell",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p, caller) => {
      const subagentSessions = parsePolicyRulePatch(
        p.subagentSessions,
        "subagentSessions",
      );
      const subagentTranscripts = parsePolicyRulePatch(
        p.subagentTranscripts,
        "subagentTranscripts",
      );
      const archivedTranscripts = parsePolicyRulePatch(
        p.archivedTranscripts,
        "archivedTranscripts",
      );
      if (
        !subagentSessions &&
        !subagentTranscripts &&
        !archivedTranscripts
      ) {
        throw new RpcParamError(
          "Provide at least one rule to update (subagentSessions, subagentTranscripts, or archivedTranscripts)",
        );
      }
      const patch: StoragePolicyPatch = {
        ...(subagentSessions ? { subagentSessions } : {}),
        ...(subagentTranscripts ? { subagentTranscripts } : {}),
        ...(archivedTranscripts ? { archivedTranscripts } : {}),
      };
      const invokerSessionId = parseOptionalString(
        p.invokerSessionId,
        "invokerSessionId",
      );
      return ctx.storage.setPolicy({
        patch,
        caller,
        invokerSessionId,
      });
    },
  });
}
