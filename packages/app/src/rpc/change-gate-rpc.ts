import * as fs from "node:fs";
import * as path from "node:path";
import type { ChangeSubject } from "@mira/ui-api";
import type { WritableConfigScope } from "../config/index.ts";
import { optionalString, requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

function requireAbsoluteOptionalCwd(
  rawCwd: string | undefined,
): string | undefined {
  if (rawCwd === undefined) return undefined;
  const trimmed = rawCwd.trim();
  if (!trimmed) return undefined;
  if (!path.isAbsolute(trimmed)) {
    throw new RpcParamError(
      `Parameter "cwd" must be an absolute path (got "${trimmed}"). Pass an absolute directory path instead of a relative path.`,
    );
  }
  return path.resolve(trimmed);
}

function parseStringListParam(raw: unknown): string[] | undefined {
  if (raw === undefined) return undefined;
  if (Array.isArray(raw)) {
    return raw.map((item) => String(item).trim()).filter(Boolean);
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return [];
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map((item) => String(item).trim()).filter(Boolean);
        }
      } catch {
        // Fall back to comma-separated list
      }
    }
    return trimmed
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return undefined;
}

function parseBoolParam(raw: unknown): boolean | undefined {
  if (typeof raw === "boolean") return raw;
  if (typeof raw === "string") {
    const low = raw.trim().toLowerCase();
    if (low === "true" || low === "1" || low === "yes") return true;
    if (low === "false" || low === "0" || low === "no") return false;
  }
  return undefined;
}

function parseIntParam(raw: unknown): number | undefined {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && raw.trim() !== "") {
    const n = Number(raw.trim());
    if (Number.isFinite(n)) return n;
  }
  return undefined;
}

function parseSubjectFromInput(p: Record<string, unknown>): ChangeSubject {
  let raw: unknown = p.subject;
  const filePath =
    optionalString(p, "file") ??
    optionalString(p, "subjectFile") ??
    optionalString(p, "subject-file");
  if (filePath) {
    let text: string;
    try {
      text = fs.readFileSync(filePath, "utf8");
    } catch (err) {
      throw new RpcParamError(
        `Failed to read subject file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      raw = JSON.parse(text);
    } catch (err) {
      throw new RpcParamError(
        `Invalid JSON in subject file "${filePath}": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  } else if (typeof raw === "string") {
    try {
      raw = JSON.parse(raw);
    } catch (err) {
      throw new RpcParamError(
        `Invalid JSON in "subject": ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new RpcParamError(
      'Must provide a "subject" object or a "--file <path>" JSON file',
    );
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj.key !== "string" || !obj.key.trim()) {
    throw new RpcParamError('subject.key must be a non-empty string');
  }
  if (typeof obj.revision !== "string" || !obj.revision.trim()) {
    throw new RpcParamError('subject.revision must be a non-empty string');
  }
  if (typeof obj.cwd !== "string" || !obj.cwd.trim()) {
    throw new RpcParamError('subject.cwd must be a non-empty string');
  }
  if (typeof obj.title !== "string") {
    throw new RpcParamError('subject.title must be a string');
  }
  return {
    key: obj.key.trim(),
    revision: obj.revision.trim(),
    cwd: obj.cwd.trim(),
    title: obj.title,
    ...(typeof obj.description === "string"
      ? { description: obj.description }
      : {}),
    files: Array.isArray(obj.files)
      ? obj.files.map((f) => {
          const rec = (f ?? {}) as Record<string, unknown>;
          return {
            path: String(rec.path ?? ""),
            additions: Number(rec.additions ?? 0),
            deletions: Number(rec.deletions ?? 0),
            ...(typeof rec.patch === "string" ? { patch: rec.patch } : {}),
          };
        })
      : [],
    diff: typeof obj.diff === "string" ? obj.diff : "",
    labels: Array.isArray(obj.labels)
      ? obj.labels.map((l) => String(l))
      : [],
  };
}

export function registerChangeGateRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "change.gate.evaluate",
    domain: "change",
    action: "gate.evaluate",
    kind: "command",
    description:
      "Evaluate a ChangeSubject JSON file or inline payload through the Core ChangeGateService (for local debugging/preview)",
    positionalArgs: ["file"],
    inputSchema: {
      type: "object",
      properties: {
        file: {
          type: "string",
          format: "local-path",
          description: "Path to a JSON file containing a ChangeSubject",
        },
        subject: {
          type: "object",
          description: "Inline ChangeSubject payload (alternative to --file)",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const subject = parseSubjectFromInput(p);
      return ctx.changeGate.evaluate(subject);
    },
  });

  ctx.commands.register({
    id: "change.gate.get",
    domain: "change",
    action: "gate.get",
    kind: "query",
    description:
      "Get the persisted ChangeVerdict for a change key (optionally requiring a matching revision)",
    positionalArgs: ["key"],
    inputSchema: {
      type: "object",
      required: ["key"],
      properties: {
        key: {
          type: "string",
          description: 'Stable change key (e.g. "github:owner/repo#123")',
        },
        revision: {
          type: "string",
          description: "Optional revision (e.g. head SHA) that must match",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const key = requireString(p, "key");
      const revision = optionalString(p, "revision");
      const verdict = await ctx.changeGate.get(key, revision);
      return { found: Boolean(verdict), verdict: verdict ?? null };
    },
  });

  ctx.commands.register({
    id: "change.gate.stats",
    domain: "change",
    action: "gate.stats",
    kind: "query",
    description:
      "Summarize how many changes the Core ChangeGateService allowed or flagged as high-risk",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory filter",
        },
        since: {
          type: "integer",
          description: "Optional Unix timestamp (ms) lower bound",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const cwd = requireAbsoluteOptionalCwd(optionalString(p, "cwd"));
      const since = parseIntParam(p.since);
      return ctx.changeGate.stats({
        ...(cwd ? { cwd } : {}),
        ...(since !== undefined ? { since } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "change.gate.policy.get",
    domain: "change",
    action: "gate.policy.get",
    kind: "query",
    description:
      "Get the effective ChangeGatePolicy (merging global defaults, user config, and optional project overrides)",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory for resolving project-level overrides",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const cwd = requireAbsoluteOptionalCwd(optionalString(p, "cwd"));
      return ctx.changeGate.getPolicy(cwd);
    },
  });

  ctx.commands.register({
    id: "change.gate.policy.set",
    domain: "change",
    action: "gate.policy.set",
    kind: "command",
    description:
      "Update the merge-gate policy; with --cwd and no --scope the change stays on this machine (local) / 更新合并闸策略；给了 --cwd 未给 --scope 时只在本机生效（local）",
    inputSchema: {
      type: "object",
      properties: {
        cwd: {
          type: "string",
          format: "local-path",
          description: "Optional project directory (absolute path) / 项目目录（绝对路径，可选）",
        },
        scope: {
          type: "string",
          enum: ["global", "project", "local"],
          description:
            "Target layer / 目标层: global = ~/.mira/config.yml; project = <repo>/.mira/config.yml (committed to git / 提交进 git); local = ~/.mira/projects/<id>/config.yml (this machine only / 仅本机). Default: local with --cwd, else global / 默认：给了 --cwd 为 local，否则 global",
        },
        blockedPaths: {
          type: "string",
          description: "Comma-separated or JSON array of high-risk path globs",
        },
        sqlScan: {
          type: "boolean",
          description: "Scan added lines of .sql and migration files for destructive SQL operations",
        },
        blockedLabels: {
          type: "string",
          description: "Comma-separated or JSON array of labels that require approval",
        },
        policy: {
          type: "object",
          description: "Structured ChangeGatePolicyPatch object",
        },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const cwd = requireAbsoluteOptionalCwd(optionalString(p, "cwd"));
      const rawScope = optionalString(p, "scope");
      let scope: WritableConfigScope | undefined;
      if (rawScope !== undefined) {
        if (
          rawScope !== "global" &&
          rawScope !== "project" &&
          rawScope !== "local"
        ) {
          throw new RpcParamError(
            'Parameter "scope" must be one of "global", "project", "local"',
          );
        }
        scope = rawScope;
      }

      const basePatch =
        p.policy && typeof p.policy === "object" && !Array.isArray(p.policy)
          ? { ...(p.policy as Record<string, unknown>) }
          : {};

      const blockedPaths = parseStringListParam(
        p.blockedPaths ?? p["blocked-paths"],
      );
      if (blockedPaths !== undefined) basePatch.blockedPaths = blockedPaths;
      const sqlScan = parseBoolParam(p.sqlScan ?? p["sql-scan"]);
      if (sqlScan !== undefined) basePatch.sqlScan = sqlScan;
      const blockedLabels = parseStringListParam(
        p.blockedLabels ?? p["blocked-labels"],
      );
      if (blockedLabels !== undefined) basePatch.blockedLabels = blockedLabels;
      return ctx.changeGate.setPolicy(basePatch, {
        ...(cwd ? { cwd } : {}),
        ...(scope ? { scope } : {}),
      });
    },
  });
}
