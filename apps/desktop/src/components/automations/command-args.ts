import type { JsonSchema } from "@mira/ui-api";

/** Control a command argument renders with, derived from its `inputSchema` property. */
export type CommandArgFieldKind =
  | "boolean"
  | "enum"
  | "number"
  | "string"
  | "multiline"
  | "model"
  | "permission";

export interface CommandArgField {
  readonly key: string;
  readonly kind: CommandArgFieldKind;
  readonly description?: string;
  readonly required: boolean;
  readonly options?: readonly string[];
}

function fieldKind(prop: JsonSchema): CommandArgFieldKind | null {
  if (prop.type === "boolean") return "boolean";
  if (prop.type === "number" || prop.type === "integer") return "number";
  if (prop.type !== "string") return null;
  if (prop.format === "model-ref") return "model";
  if (prop.format === "permission-mode") return "permission";
  if (prop.format === "multiline") return "multiline";
  if (prop.enum && prop.enum.length > 0) return "enum";
  return "string";
}

/**
 * Form fields for a command's `inputSchema`, in schema order. Properties without a
 * scalar control (arrays, objects) are left out; values for them stay in the args
 * untouched and are listed as other parameters. `null` when the schema declares none.
 */
export function parseCommandArgFields(
  schema: JsonSchema | undefined,
): readonly CommandArgField[] | null {
  const properties = schema?.properties;
  if (!properties) return null;
  const required = new Set(schema.required ?? []);
  const fields: CommandArgField[] = [];
  for (const [key, prop] of Object.entries(properties)) {
    const kind = fieldKind(prop);
    if (!kind) continue;
    fields.push({
      key,
      kind,
      ...(prop.description ? { description: prop.description } : {}),
      required: required.has(key),
      ...(kind === "enum" ? { options: prop.enum?.map(String) } : {}),
    });
  }
  return fields.length > 0 ? fields : null;
}

/** Plain digits become a number; anything else (e.g. `{{item.data.number}}`) stays a string. */
export function coerceNumberArg(raw: string): number | string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  return /^-?\d+(\.\d+)?$/.test(trimmed) ? Number(trimmed) : trimmed;
}

/** Keeps only the args `fields` declares (used when switching to another command). */
export function pickDeclaredArgs(
  args: Readonly<Record<string, unknown>>,
  fields: readonly CommandArgField[] | null,
): Record<string, unknown> {
  if (!fields) return { ...args };
  const next: Record<string, unknown> = {};
  for (const f of fields) {
    if (args[f.key] !== undefined) next[f.key] = args[f.key];
  }
  return next;
}

/** Arg keys present in `args` that the form does not render. */
export function otherArgKeys(
  args: Readonly<Record<string, unknown>>,
  fields: readonly CommandArgField[],
): string[] {
  const known = new Set(fields.map((f) => f.key));
  return Object.keys(args).filter((k) => !known.has(k) && args[k] !== undefined);
}
