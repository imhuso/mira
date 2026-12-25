import { parse, stringify } from "yaml";
import { z } from "zod";
import type {
  KernelLogger,
  PluginEntryConfig,
  PluginPreset,
  PluginSettingValidationResult,
  PluginsFileConfig,
} from "./types.ts";

export const CURRENT_PLUGINS_SCHEMA_VERSION = 3;

const presetSchema = z.enum(["essentials", "all"]);

const pluginEntrySchema = z.object({
  id: z.string().min(1),
  enabled: z.boolean().optional(),
  config: z.record(z.string(), z.unknown()).optional(),
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parsePluginsYaml(
  content: string,
  logger?: KernelLogger,
): PluginsFileConfig {
  let raw: unknown;
  try {
    raw = parse(content);
  } catch (err) {
    logger?.warn("Failed to parse plugins.yml; falling back to empty config", err);
    return {};
  }

  if (raw == null) {
    return {};
  }
  if (!isPlainObject(raw)) {
    logger?.warn("Invalid plugins.yml root (expected mapping); falling back to empty config");
    return {};
  }

  let schemaVersion: number | undefined;
  if ("schemaVersion" in raw && raw.schemaVersion !== undefined) {
    if (
      typeof raw.schemaVersion === "number" &&
      Number.isInteger(raw.schemaVersion) &&
      raw.schemaVersion >= 1
    ) {
      schemaVersion = raw.schemaVersion;
    } else {
      logger?.warn(`Invalid "schemaVersion" value in plugins.yml; ignoring`);
    }
  }

  let preset: PluginPreset | undefined;
  if ("preset" in raw && raw.preset !== undefined) {
    const parsedPreset = presetSchema.safeParse(raw.preset);
    if (parsedPreset.success) {
      preset = parsedPreset.data;
    } else {
      logger?.warn(
        `Invalid "preset" value in plugins.yml; ignoring`,
        parsedPreset.error,
      );
    }
  }

  let plugins: PluginEntryConfig[] | undefined;
  if ("plugins" in raw && raw.plugins !== undefined) {
    if (!Array.isArray(raw.plugins)) {
      logger?.warn('Invalid "plugins" list in plugins.yml (expected array); ignoring');
    } else {
      const validEntries: PluginEntryConfig[] = [];
      for (let i = 0; i < raw.plugins.length; i++) {
        const item: unknown = raw.plugins[i];
        const parsedEntry = pluginEntrySchema.safeParse(item);
        if (parsedEntry.success) {
          validEntries.push(parsedEntry.data);
          continue;
        }
        // Attempt per-field recovery if item has a valid string id.
        if (isPlainObject(item) && typeof item.id === "string" && item.id.length > 0) {
          const recovered: {
            id: string;
            enabled?: boolean;
            config?: Record<string, unknown>;
          } = { id: item.id };

          if ("enabled" in item && item.enabled !== undefined) {
            if (typeof item.enabled === "boolean") {
              recovered.enabled = item.enabled;
            } else {
              logger?.warn(
                `Invalid "enabled" field for plugin "${item.id}" in plugins.yml; ignoring`,
              );
            }
          }
          if ("config" in item && item.config !== undefined) {
            if (isPlainObject(item.config)) {
              recovered.config = item.config;
            } else {
              logger?.warn(
                `Invalid "config" field for plugin "${item.id}" in plugins.yml; ignoring`,
              );
            }
          }
          validEntries.push(recovered);
        } else {
          logger?.warn(
            `Invalid plugin entry at index ${i} in plugins.yml; skipping`,
            parsedEntry.error,
          );
        }
      }
      plugins = validEntries;
    }
  }

  return {
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    ...(preset !== undefined ? { preset } : {}),
    ...(plugins !== undefined ? { plugins } : {}),
  };
}

function ensureDefaultEnabledEntries(
  entries: PluginEntryConfig[],
  ids: readonly string[],
): void {
  const indexById = new Map<string, number>();
  for (let i = 0; i < entries.length; i++) {
    indexById.set(entries[i]!.id, i);
  }
  for (const id of ids) {
    const idx = indexById.get(id);
    if (idx === undefined) {
      entries.push({ id, enabled: true });
      indexById.set(id, entries.length - 1);
    } else {
      const cur = entries[idx]!;
      if (cur.enabled === undefined) {
        entries[idx] = { ...cur, enabled: true };
      }
    }
  }
}

export function migratePluginsConfigOnStartup(options: {
  readonly existing: PluginsFileConfig | undefined;
  readonly isExistingInstall: boolean;
  readonly legacyDefaultEnabledIds: readonly string[];
  readonly legacyV2DefaultEnabledIds?: readonly string[];
}): { readonly config: PluginsFileConfig; readonly changed: boolean } {
  const currentVersion = options.existing?.schemaVersion ?? 1;
  if (currentVersion >= CURRENT_PLUGINS_SCHEMA_VERSION) {
    return { config: options.existing ?? {}, changed: false };
  }

  const preset = options.existing?.preset;
  const existingPlugins = options.existing?.plugins ?? [];

  if (!options.isExistingInstall) {
    return {
      config: {
        schemaVersion: CURRENT_PLUGINS_SCHEMA_VERSION,
        ...(preset !== undefined ? { preset } : {}),
        ...(existingPlugins.length > 0 ? { plugins: existingPlugins } : {}),
      },
      changed: true,
    };
  }

  const entries = [...existingPlugins];
  if (preset !== "essentials") {
    if (currentVersion < 2) {
      ensureDefaultEnabledEntries(entries, options.legacyDefaultEnabledIds);
    }
    if (currentVersion < 3 && options.legacyV2DefaultEnabledIds) {
      ensureDefaultEnabledEntries(entries, options.legacyV2DefaultEnabledIds);
    }
  }

  return {
    config: {
      schemaVersion: CURRENT_PLUGINS_SCHEMA_VERSION,
      ...(preset !== undefined ? { preset } : {}),
      ...(entries.length > 0 ? { plugins: entries } : {}),
    },
    changed: true,
  };
}

export function serializePluginsYaml(config: PluginsFileConfig): string {
  const output: {
    schemaVersion?: number;
    preset?: PluginPreset;
    plugins?: PluginEntryConfig[];
  } = {};

  if (config.schemaVersion !== undefined) {
    output.schemaVersion = config.schemaVersion;
  }

  if (config.preset !== undefined) {
    output.preset = config.preset;
  }

  if (config.plugins && config.plugins.length > 0) {
    const minimalEntries: PluginEntryConfig[] = [];
    for (const entry of config.plugins) {
      const hasConfig =
        entry.config !== undefined && Object.keys(entry.config).length > 0;
      if (entry.enabled !== undefined || hasConfig) {
        minimalEntries.push({
          id: entry.id,
          ...(entry.enabled !== undefined ? { enabled: entry.enabled } : {}),
          ...(hasConfig ? { config: entry.config } : {}),
        });
      }
    }
    if (minimalEntries.length > 0) {
      output.plugins = minimalEntries;
    }
  }

  return stringify(output);
}

export function exportSettingsJsonSchema(
  schema: z.ZodType,
): Record<string, unknown> {
  return z.toJSONSchema(schema) as Record<string, unknown>;
}

/**
 * Unwrap Zod v4 wrappers (default, optional, nullable, pipe/transform, catch)
 * to inspect an underlying ZodObject for per-field recovery.
 */
function unwrapToObjectSchema(schema: z.ZodType): z.ZodObject<z.ZodRawShape> | null {
  let current: unknown = schema;
  for (let depth = 0; depth < 12; depth++) {
    if (current instanceof z.ZodObject) {
      return current;
    }
    if (current instanceof z.ZodDefault || current instanceof z.ZodOptional || current instanceof z.ZodNullable || current instanceof z.ZodCatch) {
      current = current.def.innerType;
      continue;
    }
    if (current instanceof z.ZodPipe) {
      current = current.def.in;
      continue;
    }
    break;
  }
  return null;
}

function recoverFieldValue(
  fieldSchema: z.ZodType,
  rawValue: unknown,
  keyPath: string,
  logger?: KernelLogger,
  pluginId?: string,
): { ok: boolean; value: unknown } {
  const direct = fieldSchema.safeParse(rawValue);
  if (direct.success) {
    return { ok: true, value: direct.data };
  }

  // Recurse into nested object schemas so valid sibling fields are preserved.
  const nestedObj = unwrapToObjectSchema(fieldSchema);
  if (nestedObj && isPlainObject(rawValue)) {
    const recoveredNested = recoverObjectFields(
      nestedObj,
      rawValue,
      keyPath,
      logger,
      pluginId,
    );
    const reparsed = fieldSchema.safeParse(recoveredNested);
    if (reparsed.success) {
      return { ok: true, value: reparsed.data };
    }
  }

  logger?.warn(
    `Invalid config field "${keyPath}" for plugin "${pluginId ?? "unknown"}"; falling back to default`,
    direct.error,
  );
  const fallback = fieldSchema.safeParse(undefined);
  if (fallback.success) {
    return { ok: true, value: fallback.data };
  }
  const emptyObjFallback = fieldSchema.safeParse({});
  if (emptyObjFallback.success) {
    return { ok: true, value: emptyObjFallback.data };
  }
  return { ok: false, value: undefined };
}

function recoverObjectFields(
  objectSchema: z.ZodObject<z.ZodRawShape>,
  input: Record<string, unknown>,
  prefix: string,
  logger?: KernelLogger,
  pluginId?: string,
): Record<string, unknown> {
  const shape = objectSchema.shape as Record<string, z.ZodType>;
  const recovered: Record<string, unknown> = {};

  for (const [key, fieldSchema] of Object.entries(shape)) {
    const keyPath = prefix ? `${prefix}.${key}` : key;
    if (key in input) {
      const res = recoverFieldValue(fieldSchema, input[key], keyPath, logger, pluginId);
      if (res.ok) {
        recovered[key] = res.value;
      }
    } else {
      const fallback = fieldSchema.safeParse(undefined);
      if (fallback.success) {
        recovered[key] = fallback.data;
      }
    }
  }
  return recovered;
}

export function synthesizePluginConfig<T = Record<string, unknown>>(
  schema: z.ZodType<T> | undefined,
  userConfig: Record<string, unknown> | undefined,
  logger?: KernelLogger,
  pluginId?: string,
): T {
  if (!schema) {
    return { ...(userConfig ?? {}) } as T;
  }

  const input = userConfig ?? {};
  const direct = schema.safeParse(input);
  if (direct.success) {
    return direct.data;
  }

  const objectSchema = unwrapToObjectSchema(schema);
  if (objectSchema && isPlainObject(input)) {
    const recovered = recoverObjectFields(objectSchema, input, "", logger, pluginId);
    const recoveredResult = schema.safeParse(recovered);
    if (recoveredResult.success) {
      return recoveredResult.data as T;
    }
  }

  logger?.warn(
    `Invalid config for plugin "${pluginId ?? "unknown"}"; falling back to defaults`,
    direct.error,
  );
  const defaultResult = schema.safeParse({});
  if (defaultResult.success) {
    return defaultResult.data as T;
  }
  const undefinedResult = schema.safeParse(undefined);
  if (undefinedResult.success) {
    return undefinedResult.data as T;
  }
  return {} as T;
}

function coerceStringForFieldSchema(fieldSchema: z.ZodType, raw: string): unknown {
  let current: unknown = fieldSchema;
  for (let depth = 0; depth < 12; depth++) {
    if (
      current instanceof z.ZodDefault ||
      current instanceof z.ZodOptional ||
      current instanceof z.ZodNullable ||
      current instanceof z.ZodCatch
    ) {
      current = current.def.innerType;
      continue;
    }
    if (current instanceof z.ZodPipe) {
      current = current.def.in;
      continue;
    }
    break;
  }

  if (current instanceof z.ZodBoolean) {
    if (raw === "true" || raw === "1") return true;
    if (raw === "false" || raw === "0") return false;
    return raw;
  }
  if (current instanceof z.ZodNumber) {
    if (raw.trim() !== "") {
      const n = Number(raw);
      if (Number.isFinite(n)) return n;
    }
    return raw;
  }
  if (
    current instanceof z.ZodArray ||
    current instanceof z.ZodObject ||
    current instanceof z.ZodRecord
  ) {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}

export function validatePluginSettingField(
  schema: z.ZodType | undefined,
  key: string,
  rawValue: unknown,
): PluginSettingValidationResult {
  if (!schema) {
    return {
      ok: false,
      field: key,
      reason: "Plugin does not define any settings schema",
    };
  }
  const objectSchema = unwrapToObjectSchema(schema);
  if (!objectSchema) {
    return {
      ok: false,
      field: key,
      reason: "Plugin settings schema is not an object schema",
    };
  }
  const shape = objectSchema.shape as Record<string, z.ZodType>;
  const fieldSchema = shape[key];
  if (!fieldSchema) {
    const allowed = Object.keys(shape);
    return {
      ok: false,
      field: key,
      reason:
        allowed.length > 0
          ? `Unknown setting key "${key}". Allowed keys: ${allowed.join(", ")}`
          : `Unknown setting key "${key}"`,
    };
  }

  const direct = fieldSchema.safeParse(rawValue);
  if (direct.success) {
    return { ok: true, value: direct.data };
  }

  if (typeof rawValue === "string") {
    const coerced = coerceStringForFieldSchema(fieldSchema, rawValue);
    if (coerced !== rawValue) {
      const retried = fieldSchema.safeParse(coerced);
      if (retried.success) {
        return { ok: true, value: retried.data };
      }
      const reason = retried.error.issues.map((i) => i.message).join("; ");
      return { ok: false, field: key, reason: reason || "Invalid value" };
    }
  }

  const reason = direct.error.issues.map((i) => i.message).join("; ");
  return { ok: false, field: key, reason: reason || "Invalid value" };
}
