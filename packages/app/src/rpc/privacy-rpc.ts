import { PRIVACY_MODEL_IDS, type PrivacyModelId, type PrivacyModelStatus } from "@mira/privacy-api";
import { resolvePrivacyConfig } from "../config/config-schema.ts";
import { AppError } from "../errors.ts";
import type { PrivacyConfig } from "../config/config-schema.ts";
import {
  PRIVACY_TERM_KIND,
  PrivacyHoldError,
  type PrivacyAction,
  type PrivacyListName,
  type PrivacyService,
  type PrivacyStatRow,
} from "../privacy/privacy-service.ts";
import {
  buildPrivacyCoverage,
  buildPrivacyStatus,
  type PrivacyCoverageView,
  type PrivacyEngineStatus,
  type PrivacyProviderInput,
  type PrivacyStatusView,
} from "../privacy/privacy-status.ts";
import { requireString } from "./params.ts";
import { RpcParamError, type RpcContext } from "./types.ts";

const ACTIONS: readonly PrivacyAction[] = ["mask", "warn", "block", "off"];
const MODES = ["auto", "on", "off"] as const;
const LISTS: readonly PrivacyListName[] = ["terms", "allow"];

export interface PrivacySnapshot {
  readonly service: PrivacyService;
  readonly config: PrivacyConfig;
  readonly providers: readonly PrivacyProviderInput[];
  readonly engines: readonly PrivacyEngineStatus[];
  readonly defaultEngineId?: string;
}

/** Compact status view shared by `privacy.status`, the setters and the `privacy` tool. */
export function privacyStatusView(snapshot: PrivacySnapshot): PrivacyStatusView {
  return buildPrivacyStatus({
    service: snapshot.service,
    config: snapshot.config,
    providers: snapshot.providers,
    engines: snapshot.engines,
    ...(snapshot.defaultEngineId !== undefined
      ? { defaultEngineId: snapshot.defaultEngineId }
      : {}),
  });
}

export function privacyCoverageView(snapshot: PrivacySnapshot): PrivacyCoverageView {
  return buildPrivacyCoverage({
    service: snapshot.service,
    config: snapshot.config,
    providers: snapshot.providers,
    engines: snapshot.engines,
    ...(snapshot.defaultEngineId !== undefined
      ? { defaultEngineId: snapshot.defaultEngineId }
      : {}),
  });
}

/** Current settings, providers and engine capabilities. Reads only; safe to expose remotely. */
export async function readPrivacySnapshot(ctx: RpcContext): Promise<PrivacySnapshot> {
  const service = ctx.privacy;
  let providers: readonly PrivacyProviderInput[] = [];
  try {
    providers = (await ctx.models.listProviders()).map((p) => ({
      id: p.id,
      label: p.label,
      ...(p.baseUrl ? { baseUrl: p.baseUrl } : {}),
      ...(p.runtimeId ? { runtimeId: p.runtimeId } : {}),
    }));
  } catch {
    // Provider discovery is best effort; engines still show which runtimes are covered.
  }
  const engines: PrivacyEngineStatus[] = ctx.runtimes.list().map((rt) => ({
    id: rt.id,
    outboundPrivacy: rt.capabilities().outboundPrivacy === true,
  }));
  return {
    service,
    config: readPrivacyConfig(ctx),
    providers,
    engines,
    defaultEngineId: ctx.runtimes.getConfiguredRuntimeId(),
  };
}

/** Everything `privacy.*` commands and the `privacy` tool need to read/write settings. */
export interface PrivacyConfigHost {
  readonly kernel: Pick<RpcContext["kernel"], "events">;
  readonly configService: Pick<RpcContext["configService"], "set">;
  getConfigStore(): { read(): { privacy?: Partial<PrivacyConfig> } };
}

export function readPrivacyConfig(ctx: Pick<PrivacyConfigHost, "getConfigStore">): PrivacyConfig {
  return resolvePrivacyConfig(ctx.getConfigStore().read().privacy);
}

/** Writes one unified `privacy.*` key in global scope and broadcasts the change. */
export function writePrivacyConfig(ctx: PrivacyConfigHost, key: string, value: unknown): void {
  try {
    const result = ctx.configService.set(key, value, { scope: "global" });
    ctx.kernel.events.emit("config.updated", {
      ok: true,
      key: result.key,
      value: result.value,
      scope: result.scope,
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new AppError(
      msg.includes("Unknown configuration key") ? "UNKNOWN_CONFIG_KEY" : "INVALID_CONFIG_VALUE",
      -32602,
      msg,
      { key },
    );
  }
}

/** Turns a hold error into an RPC error whose `error.data.code` is the documented code. */
export function rethrowPrivacyHold(err: unknown): never {
  if (err instanceof PrivacyHoldError) {
    throw new AppError(err.code, -32090, err.message);
  }
  throw err;
}

function requireList(p: Record<string, unknown>): PrivacyListName {
  const list = requireString(p, "list");
  if (!(LISTS as readonly string[]).includes(list)) {
    throw new RpcParamError('Invalid "list": expected "terms" or "allow"');
  }
  return list as PrivacyListName;
}

function emitListChange(ctx: RpcContext, list: PrivacyListName): void {
  const service = ctx.privacy;
  ctx.kernel.events.emit("privacy.updated", {
    list,
    terms: service.listEntries("terms").length,
    allow: service.listEntries("allow").length,
  });
}

function tally(rows: readonly PrivacyStatRow[], key: (r: PrivacyStatRow) => string): { key: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const row of rows) {
    const k = key(row);
    counts.set(k, (counts.get(k) ?? 0) + row.count);
  }
  return [...counts].map(([k, count]) => ({ key: k, count }));
}

function byCountDesc(a: { key: string; count: number }, b: { key: string; count: number }): number {
  return b.count - a.count || a.key.localeCompare(b.key);
}

export function privacyStats(service: PrivacyService, days: number): {
  readonly total: number;
  readonly byKind: readonly { key: string; count: number }[];
  readonly byProvider: readonly { key: string; count: number }[];
  readonly byProject: readonly { key: string; count: number }[];
  readonly byDay: readonly { key: string; count: number }[];
} {
  const rows = service.statRows(days);
  return {
    total: rows.reduce((sum, r) => sum + r.count, 0),
    byKind: tally(rows, (r) => r.kind).sort(byCountDesc),
    byProvider: tally(rows, (r) => r.provider).sort(byCountDesc),
    byProject: tally(rows, (r) => r.project).sort(byCountDesc),
    byDay: tally(rows, (r) => r.day).sort((a, b) => a.key.localeCompare(b.key)),
  };
}

function parseDays(p: Record<string, unknown>): number {
  const raw = p.days;
  if (raw === undefined) return 7;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 30) {
    throw new RpcParamError('Invalid "days": expected an integer between 1 and 30');
  }
  return raw;
}

function optionalAction(p: Record<string, unknown>): PrivacyAction | undefined {
  const raw = p.action;
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !(ACTIONS as readonly string[]).includes(raw)) {
    throw new RpcParamError(`Invalid "action": expected one of ${ACTIONS.join(", ")}`);
  }
  return raw as PrivacyAction;
}

export function parseRecordLimit(raw: unknown): number {
  if (raw === undefined) return 20;
  if (typeof raw !== "number" || !Number.isInteger(raw) || raw < 1 || raw > 200) {
    throw new RpcParamError('Invalid "limit": expected an integer between 1 and 200');
  }
  return raw;
}

function requireRecordValue(service: PrivacyService, p: Record<string, unknown>): string {
  const value = service.revealRecordValue(requireString(p, "ref"));
  if (value === undefined) {
    throw new AppError(
      "PRIVACY_VALUE_FORGOTTEN",
      -32004,
      "The real value is no longer in memory. Values are never saved, so they are gone after a restart.",
    );
  }
  return value;
}

/**
 * Outbound privacy commands: settings, per-kind/per-provider policy, the user's own
 * word lists, value-free statistics and per-request records. Values never appear in results
 * except for `privacy.list.reveal` and `privacy.record.reveal`, which are local-only.
 */
export function registerPrivacyRpcCommands(ctx: RpcContext): void {
  ctx.commands.register({
    id: "privacy.status",
    domain: "privacy",
    action: "status",
    kind: "query",
    description: "Show outbound privacy masking settings, per-kind actions and per-provider protection",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: async () => privacyStatusView(await readPrivacySnapshot(ctx)),
  });

  ctx.commands.register({
    id: "privacy.set",
    domain: "privacy",
    action: "set",
    kind: "command",
    description: "Turn outbound privacy masking on or off, and enable/disable secret or personal protection",
    inputSchema: {
      type: "object",
      properties: {
        enabled: { type: "boolean", description: "Mask sensitive values before they leave this Mac" },
        secrets: { type: "boolean", description: "Protect keys, tokens and passwords" },
        personal: { type: "boolean", description: "Protect emails, phone numbers, ID and bank card numbers" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      for (const key of ["enabled", "secrets", "personal"] as const) {
        const value = p[key];
        if (value === undefined) continue;
        if (typeof value !== "boolean") {
          throw new RpcParamError(`Invalid "${key}": expected boolean`);
        }
        writePrivacyConfig(ctx, `privacy.${key}`, value);
      }
      return privacyStatusView(await readPrivacySnapshot(ctx));
    },
  });

  ctx.commands.register({
    id: "privacy.kind.set",
    domain: "privacy",
    action: "kind.set",
    kind: "command",
    positionalArgs: ["kind", "action"],
    description: "Set how one kind of sensitive value is handled (mask, warn, block or off)",
    inputSchema: {
      type: "object",
      required: ["kind", "action"],
      properties: {
        kind: { type: "string", description: "Kind ID from privacy.status (e.g. EMAIL, or TERM for the word list)" },
        action: { type: "string", enum: [...ACTIONS], description: "mask, warn, block or off" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const kind = requireString(p, "kind");
      const action = optionalAction(p);
      if (!action) {
        throw new RpcParamError('Missing required parameter "action"');
      }
      const known = ctx.privacy.kindCatalog().map((k) => k.kind);
      if (!known.includes(kind) && kind !== PRIVACY_TERM_KIND) {
        throw new RpcParamError(
          `Unknown privacy kind "${kind}"; see privacy.status. Detector kinds: ${known.join(", ") || "(none)"}`,
        );
      }
      const current = readPrivacyConfig(ctx);
      writePrivacyConfig(ctx, "privacy.kinds", { ...current.kinds, [kind]: action });
      return privacyStatusView(await readPrivacySnapshot(ctx));
    },
  });

  ctx.commands.register({
    id: "privacy.provider.set",
    domain: "privacy",
    action: "provider.set",
    kind: "command",
    positionalArgs: ["provider", "mode"],
    description: "Mask requests to one model provider always (on), never (off), or automatically (auto)",
    inputSchema: {
      type: "object",
      required: ["provider", "mode"],
      properties: {
        provider: { type: "string", description: "Model provider ID from privacy.status" },
        mode: { type: "string", enum: [...MODES], description: "auto, on or off" },
      },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const provider = requireString(p, "provider");
      const mode = requireString(p, "mode");
      if (!(MODES as readonly string[]).includes(mode)) {
        throw new RpcParamError(`Invalid "mode": expected one of ${MODES.join(", ")}`);
      }
      const current = readPrivacyConfig(ctx);
      writePrivacyConfig(ctx, "privacy.providers", { ...current.providers, [provider]: mode });
      return privacyStatusView(await readPrivacySnapshot(ctx));
    },
  });

  ctx.commands.register({
    id: "privacy.list",
    domain: "privacy",
    action: "list",
    kind: "query",
    positionalArgs: ["list"],
    description: "List entries of a privacy word list without their values (terms: always mask; allow: never mask)",
    inputSchema: {
      type: "object",
      required: ["list"],
      properties: { list: { type: "string", enum: [...LISTS], description: "terms or allow" } },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const list = requireList(p);
      try {
        return ctx.privacy.listEntries(list);
      } catch (err) {
        rethrowPrivacyHold(err);
      }
    },
  });

  ctx.commands.register({
    id: "privacy.list.reveal",
    domain: "privacy",
    action: "list.reveal",
    kind: "query",
    positionalArgs: ["list"],
    description: "Show the values in a privacy word list (local UI only)",
    inputSchema: {
      type: "object",
      required: ["list"],
      properties: { list: { type: "string", enum: [...LISTS], description: "terms or allow" } },
    },
    outputSchema: { type: "array" },
    handler: (p) => {
      const list = requireList(p);
      try {
        return ctx.privacy.revealEntries(list);
      } catch (err) {
        rethrowPrivacyHold(err);
      }
    },
  });

  ctx.commands.register({
    id: "privacy.list.add",
    domain: "privacy",
    action: "list.add",
    kind: "command",
    positionalArgs: ["list", "values"],
    description: "Add words to a privacy word list (values stay on this Mac)",
    inputSchema: {
      type: "object",
      required: ["list", "values"],
      properties: {
        list: { type: "string", enum: [...LISTS], description: "terms or allow" },
        values: { type: "array", items: { type: "string" }, description: "Values to add" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const list = requireList(p);
      const raw = p.values;
      if (!Array.isArray(raw) || raw.some((v) => typeof v !== "string")) {
        throw new RpcParamError('Invalid "values": expected an array of strings');
      }
      try {
        const ids = ctx.privacy.addEntries(list, raw as string[]);
        if (ids.length > 0) emitListChange(ctx, list);
        return { added: ids.length };
      } catch (err) {
        rethrowPrivacyHold(err);
      }
    },
  });

  ctx.commands.register({
    id: "privacy.list.remove",
    domain: "privacy",
    action: "list.remove",
    kind: "command",
    positionalArgs: ["list", "id"],
    description: "Remove one entry from a privacy word list by id",
    inputSchema: {
      type: "object",
      required: ["list", "id"],
      properties: {
        list: { type: "string", enum: [...LISTS], description: "terms or allow" },
        id: { type: "string", description: "Entry id from privacy.list" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const list = requireList(p);
      const id = requireString(p, "id");
      try {
        const removed = ctx.privacy.removeEntry(list, id);
        if (removed) emitListChange(ctx, list);
        return { removed };
      } catch (err) {
        rethrowPrivacyHold(err);
      }
    },
  });

  ctx.commands.register({
    id: "privacy.preview",
    domain: "privacy",
    action: "preview",
    kind: "query",
    positionalArgs: ["text"],
    description: "Dry run: show how a sample text would be masked, with hit positions (nothing is stored)",
    inputSchema: {
      type: "object",
      required: ["text"],
      properties: { text: { type: "string", description: "Sample text to inspect" } },
    },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const text = requireString(p, "text");
      try {
        return await ctx.privacy.inspect(text);
      } catch (err) {
        rethrowPrivacyHold(err);
      }
    },
  });

  ctx.commands.register({
    id: "privacy.stats",
    domain: "privacy",
    action: "stats",
    kind: "query",
    description: "Counts of values masked, warned or blocked, by kind, provider, project and day (no values)",
    inputSchema: {
      type: "object",
      properties: {
        days: { type: "number", description: "How many days back to count (default 7, max 30)" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => privacyStats(ctx.privacy, parseDays(p as Record<string, unknown>)),
  });

  ctx.commands.register({
    id: "privacy.records",
    domain: "privacy",
    action: "records",
    kind: "query",
    description: "List requests that had values masked, warned about or held back, newest first (no real values)",
    inputSchema: {
      type: "object",
      properties: {
        limit: { type: "number", description: "How many records (default 20, max 200)" },
        before: { type: "number", description: "Only records older than this record id" },
        kind: { type: "string", description: "Only records containing this kind, e.g. API_KEY" },
        provider: { type: "string", description: "Only records for this model provider ID" },
        held: { type: "boolean", description: "Only requests that were held back" },
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const { before, kind, provider, held } = p as Record<string, unknown>;
      if (before !== undefined && typeof before !== "number") {
        throw new RpcParamError('Invalid "before": expected a record id');
      }
      return ctx.privacy.listRecords({
        limit: parseRecordLimit(p.limit),
        ...(before !== undefined ? { before } : {}),
        ...(typeof kind === "string" && kind ? { kind } : {}),
        ...(typeof provider === "string" && provider ? { provider } : {}),
        ...(held === true ? { held } : {}),
      });
    },
  });

  ctx.commands.register({
    id: "privacy.record.reveal",
    domain: "privacy",
    action: "record.reveal",
    kind: "query",
    positionalArgs: ["ref"],
    description: "Show the real value behind a recorded stand-in, while it is still in memory (local UI only)",
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: { ref: { type: "string", description: "Stand-in from privacy.records" } },
    },
    outputSchema: { type: "object" },
    handler: (p) => ({ value: requireRecordValue(ctx.privacy, p) }),
  });

  ctx.commands.register({
    id: "privacy.record.allow",
    domain: "privacy",
    action: "record.allow",
    kind: "command",
    positionalArgs: ["ref"],
    description: "Never mask the value behind a recorded stand-in again (adds it to the allow list)",
    inputSchema: {
      type: "object",
      required: ["ref"],
      properties: { ref: { type: "string", description: "Stand-in from privacy.records" } },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      const value = requireRecordValue(ctx.privacy, p);
      try {
        const added = ctx.privacy.addEntries("allow", [value]).length;
        if (added > 0) emitListChange(ctx, "allow");
        return { added };
      } catch (err) {
        rethrowPrivacyHold(err);
      }
    },
  });

  ctx.commands.register({
    id: "privacy.record.clear",
    domain: "privacy",
    action: "record.clear",
    kind: "command",
    destructive: true,
    description: "Delete all masking records (statistics are kept)",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => {
      ctx.privacy.clearRecords();
      return { cleared: true };
    },
  });

  ctx.commands.register({
    id: "privacy.model.status",
    domain: "privacy",
    action: "model.status",
    kind: "query",
    description: "Show whether names and addresses are found with the on-device model, and its install state",
    inputSchema: { type: "object", properties: {} },
    outputSchema: { type: "object" },
    handler: () => privacyModelStatus(ctx),
  });

  ctx.commands.register({
    id: "privacy.model.set",
    domain: "privacy",
    action: "model.set",
    kind: "command",
    positionalArgs: ["enabled", "model"],
    description:
      "Turn the on-device model on (installs it in the background if needed) or off, and optionally pick which model",
    inputSchema: {
      type: "object",
      required: ["enabled"],
      properties: {
        enabled: { type: "boolean", description: "Find names and addresses with the model" },
        model: MODEL_ID_SCHEMA,
      },
    },
    outputSchema: { type: "object" },
    handler: (p) => {
      if (typeof p.enabled !== "boolean") {
        throw new RpcParamError('Invalid "enabled": expected boolean');
      }
      const id = readModelId(p.model) ?? ctx.privacy.config().modelId;
      if (p.model !== undefined) writePrivacyConfig(ctx, "privacy.modelId", id);
      writePrivacyConfig(ctx, "privacy.model", p.enabled);
      ctx.privacy.model()?.configure(p.enabled, id, true);
      return privacyModelStatus(ctx);
    },
  });

  ctx.commands.register({
    id: "privacy.model.remove",
    domain: "privacy",
    action: "model.remove",
    kind: "command",
    destructive: true,
    positionalArgs: ["model"],
    description:
      "Delete the files of one on-device model, or of all; turns recognition off if the model in use is deleted",
    inputSchema: { type: "object", properties: { model: MODEL_ID_SCHEMA } },
    outputSchema: { type: "object" },
    handler: async (p) => {
      const id = readModelId(p.model);
      if (id === undefined || id === ctx.privacy.config().modelId) {
        writePrivacyConfig(ctx, "privacy.model", false);
      }
      await ctx.privacy.model()?.remove(id);
      return privacyModelStatus(ctx);
    },
  });
}

const MODEL_ID_SCHEMA = {
  type: "string",
  enum: PRIVACY_MODEL_IDS,
  description: "Model ID from privacy.model.status",
} as const;

function readModelId(value: unknown): PrivacyModelId | undefined {
  if (value === undefined) return undefined;
  const id = PRIVACY_MODEL_IDS.find((known) => known === value);
  if (!id) throw new RpcParamError(`Invalid "model": expected ${PRIVACY_MODEL_IDS.join(" or ")}`);
  return id;
}

function privacyModelStatus(ctx: RpcContext): PrivacyModelStatus {
  return (
    ctx.privacy.model()?.status() ?? {
      supported: false,
      enabled: false,
      selected: ctx.privacy.config().modelId,
      models: [],
    }
  );
}
