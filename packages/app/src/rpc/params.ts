import * as crypto from "node:crypto";
import type {
  Decision,
  RuntimeMcpServerSpec,
  UserAttachment,
} from "@mira/runtime-api";
import type { ConfigScope } from "@mira/tool-api";
import type { CallerContext } from "@mira/ui-api";
import { isCliSurfaceCaller } from "../autopilot/autopilot-service.ts";
import { expandHomePath } from "../mira-config.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(raw: unknown): Record<string, unknown> {
  return isRecord(raw) ? raw : {};
}

export function requireString(obj: Record<string, unknown>, key: string): string {
  const val = obj[key];
  if (typeof val !== "string" || val.length === 0) {
    throw new RpcParamError(`Missing or invalid string parameter "${key}"`);
  }
  return val;
}

export function optionalString(
  obj: Record<string, unknown>,
  key: string,
): string | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== "string") {
    throw new RpcParamError(`Invalid "${key}": expected string`);
  }
  return val;
}

export function optionalBoolean(
  obj: Record<string, unknown>,
  key: string,
): boolean | undefined {
  const val = obj[key];
  if (val === undefined) {
    return undefined;
  }
  if (typeof val !== "boolean") {
    throw new RpcParamError(`Invalid "${key}": expected boolean`);
  }
  return val;
}

export function parseMcpServers(
  raw: unknown,
): readonly RuntimeMcpServerSpec[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new RpcParamError('Parameter "mcpServers" must be an array');
  }
  const result: RuntimeMcpServerSpec[] = [];
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== "string" || item.name.length === 0) {
      throw new RpcParamError(
        'Each entry in "mcpServers" must have a non-empty "name"',
      );
    }
    const spec: RuntimeMcpServerSpec = {
      name: item.name,
      ...(typeof item.command === "string" ? { command: item.command } : {}),
      ...(Array.isArray(item.args) && item.args.every((a) => typeof a === "string")
        ? { args: item.args as string[] }
        : {}),
      ...(typeof item.url === "string" ? { url: item.url } : {}),
      ...(isRecord(item.env) &&
      Object.values(item.env).every((v) => typeof v === "string")
        ? { env: item.env as Record<string, string> }
        : {}),
    };
    result.push(spec);
  }
  return result;
}

export function parseAttachments(
  raw: unknown,
): readonly UserAttachment[] | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!Array.isArray(raw)) {
    throw new RpcParamError('Parameter "attachments" must be an array');
  }
  const result: UserAttachment[] = [];
  for (const item of raw) {
    if (
      !isRecord(item) ||
      (item.type !== "file" && item.type !== "image" && item.type !== "text")
    ) {
      throw new RpcParamError(
        'Each attachment must have type "file" | "image" | "text"',
      );
    }
    result.push({
      type: item.type,
      ...(typeof item.path === "string" ? { path: item.path } : {}),
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.mimeType === "string" ? { mimeType: item.mimeType } : {}),
      ...(typeof item.size === "number" && Number.isFinite(item.size)
        ? { size: item.size }
        : {}),
      ...(typeof item.content === "string" ? { content: item.content } : {}),
    });
  }
  return result;
}

export function parseDecision(raw: unknown): Decision {
  if (!isRecord(raw)) {
    throw new RpcParamError('Missing or invalid "decision" parameter');
  }
  if (raw.kind === "allow") {
    if (
      raw.scope !== undefined &&
      raw.scope !== "once" &&
      raw.scope !== "session" &&
      raw.scope !== "always"
    ) {
      throw new RpcParamError(
        'Invalid "decision.scope": expected "once" | "session" | "always"',
      );
    }
    return {
      kind: "allow",
      ...(raw.scope !== undefined ? { scope: raw.scope } : {}),
    };
  }
  if (raw.kind === "deny") {
    if (raw.reason !== undefined && typeof raw.reason !== "string") {
      throw new RpcParamError('Invalid "decision.reason": expected string');
    }
    return {
      kind: "deny",
      ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    };
  }
  throw new RpcParamError(
    'Missing or invalid "decision.kind": expected "allow" | "deny"',
  );
}

export function isSensitiveSettingField(key: string): boolean {
  return /(secret|token|password|apikey|api_key)/i.test(key);
}

export function workspaceIdForPath(resolvedPath: string): string {
  return `ws-${crypto.createHash("sha256").update(resolvedPath, "utf8").digest("hex").slice(0, 16)}`;
}

export function parseScopeParam(
  raw: unknown,
  fallback?: ConfigScope,
): ConfigScope | undefined {
  if (raw === undefined) return fallback;
  if (raw === "global" || raw === "project" || raw === "local") {
    return raw;
  }
  throw new RpcParamError(
    'Invalid "scope": expected "global" | "project" | "local"',
  );
}

export function parseOptionalCwd(raw: unknown): string | undefined {
  if (typeof raw === "string" && raw.trim().length > 0) {
    return expandHomePath(raw.trim());
  }
  return undefined;
}

export const DRIVER_EPOCH_SCHEMA = {
  type: "integer",
  description:
    "Optional autopilot driver generation; checked for CLI callers when any affected session belongs to an enabled autopilot run",
} as const;

export function parseOptionalDriverEpoch(raw: unknown): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1) {
    throw new RpcParamError('Parameter "driverEpoch" must be a positive integer');
  }
  return raw;
}

/**
 * Validates `driverEpoch` for CLI callers against every session ID a command
 * really affects (resolved from actual ask/approval/ledger records as well as
 * caller-supplied IDs). Desktop/mobile UI and in-process calls are exempt;
 * unmanaged sessions are unaffected.
 */
export function assertSessionsDriverEpoch(
  ctx: RpcContext,
  sessionIds: readonly (string | undefined | null)[],
  rawDriverEpoch: unknown,
  caller?: CallerContext,
): void {
  const driverEpoch = parseOptionalDriverEpoch(rawDriverEpoch);
  if (!isCliSurfaceCaller(caller)) return;
  const assertFn = ctx.autopilot?.assertSessionDriverEpoch;
  if (typeof assertFn !== "function") return;
  const seen = new Set<string>();
  for (const rawId of sessionIds) {
    if (typeof rawId !== "string") continue;
    const id = rawId.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    assertFn.call(ctx.autopilot, id, {
      ...(driverEpoch !== undefined ? { driverEpoch } : {}),
      enforceDriverEpoch: true,
    });
  }
}
