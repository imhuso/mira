import type { TFunction } from "i18next";
import { i18n } from "../i18n/index.ts";
import { isPlainObject, readReportJson } from "./report-json.ts";
import { getLocalizedRoleLabel, type RoleLabelLookup } from "./role-display.ts";

export interface StructuredField {
  readonly key: string;
  readonly value: string;
  readonly items?: readonly string[];
  /** Objects inside the value, one field list each; shown in a collapsed detail area. */
  readonly nested?: readonly (readonly StructuredField[])[];
  /** Entries Core dropped from this field to fit the delivery budget. */
  readonly omitted?: number;
  readonly tone?: "default" | "warning" | "danger";
}

export interface ReportTruncation {
  /** Length of the original content, when Core recorded it. */
  readonly originalChars?: number;
}

export interface StructuredReport {
  readonly primaryText?: string;
  readonly fields: readonly StructuredField[];
  readonly truncation?: ReportTruncation;
}

const PRIMARY_KEYS = ["summary", "result", "output", "message", "error"] as const;

/** Delivery bookkeeping; never listed as fields. */
const META_KEYS = new Set([
  "informalDelivery",
  "reportedEarly",
  "truncated",
  "fullResult",
  "originalChars",
  "omittedItems",
]);

const WARNING_KEYS = new Set([
  "blockedReason",
  "blocker",
  "blockers",
  "warning",
  "warnings",
  "issue",
  "issues",
]);
const DANGER_KEYS = new Set(["error", "errors"]);
const ROLE_KEYS = new Set(["role", "roles"]);
/** Fields whose values come from a small fixed vocabulary. */
const ENUM_KEYS = new Set([
  "confidence",
  "deliveryTarget",
  "kind",
  "level",
  "missing",
  "outcome",
  "priority",
  "rigor",
  "severity",
  "state",
  "status",
  "verdict",
]);

/** Separator-free lower-case spellings some models produce. */
const KEY_ALIASES: Readonly<Record<string, string>> = {
  blockedreason: "blockedReason",
  changedfiles: "changedFiles",
  exitcode: "exitCode",
  nextsteps: "nextSteps",
  testresults: "testResults",
};

const MAX_NESTING = 4;
const IDENTIFIER_RE = /^[a-z][a-zA-Z0-9]*$/;

function toCamelKey(raw: string): string {
  const trimmed = raw.trim();
  const base = trimmed === trimmed.toUpperCase() ? trimmed.toLowerCase() : trimmed;
  const camel = base.replace(/[\s_-]+(\w)/g, (_, c: string) => c.toUpperCase());
  const key = camel ? camel[0]!.toLowerCase() + camel.slice(1) : camel;
  return KEY_ALIASES[key] ?? key;
}

function localeKey(group: "fields" | "values", raw: string): string | undefined {
  const name = toCamelKey(raw);
  const key = `stream.inboxReport.${group}.${name}`;
  return IDENTIFIER_RE.test(name) && i18n.exists(key) ? key : undefined;
}

/** Localized field label; undefined for fields that belong in the raw view only. */
export function formatFieldLabel(key: string, t: TFunction): string | undefined {
  const label = localeKey("fields", key);
  return label ? t(label) : undefined;
}

/** Localizes a known enum value (`strict`, `gate`, `pass`); other text is returned as is. */
export function formatEnumValue(value: string, t: TFunction): string {
  const key = localeKey("values", value);
  return key ? t(key) : value;
}

export function formatFieldValue(
  key: string,
  value: string,
  t: TFunction,
  roleLabels?: RoleLabelLookup,
): string {
  if (value === "true" || value === "false") return formatEnumValue(value, t);
  const name = toCamelKey(key);
  if (ROLE_KEYS.has(name)) return getLocalizedRoleLabel(value, t, roleLabels);
  return ENUM_KEYS.has(name) ? formatEnumValue(value, t) : value;
}

function scalarText(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return typeof value === "number" || typeof value === "boolean" ? String(value) : "";
}

function buildField(
  key: string,
  value: unknown,
  omitted: number,
  depth: number,
): StructuredField | undefined {
  if (!localeKey("fields", key)) return undefined;
  const values: readonly unknown[] = Array.isArray(value)
    ? (value.flat(MAX_NESTING) as unknown[])
    : [value];
  const items = values.map(scalarText).filter(Boolean);
  const nested =
    depth < MAX_NESTING
      ? values
          .filter(isPlainObject)
          .map((entry) => buildFields(entry, depth + 1))
          .filter((fields) => fields.length > 0)
      : [];
  if (items.length === 0 && nested.length === 0 && omitted === 0) return undefined;
  const name = toCamelKey(key);
  return {
    key,
    value: items.join(", "),
    ...(items.length > 1 ? { items } : {}),
    ...(nested.length > 0 ? { nested } : {}),
    ...(omitted > 0 ? { omitted } : {}),
    ...(DANGER_KEYS.has(name)
      ? { tone: "danger" as const }
      : WARNING_KEYS.has(name)
        ? { tone: "warning" as const }
        : {}),
  };
}

function buildFields(rec: Record<string, unknown>, depth: number): StructuredField[] {
  return Object.entries(rec).flatMap(([key, value]) => {
    const field = META_KEYS.has(key) ? undefined : buildField(key, value, 0, depth);
    return field ? [field] : [];
  });
}

function findPrimary(rec: Record<string, unknown>): (typeof PRIMARY_KEYS)[number] | undefined {
  return PRIMARY_KEYS.find((key) => scalarText(rec[key]) && typeof rec[key] === "string");
}

/** Older Core put the whole serialized payload, cut to length, into `summary`. */
function unwrapSerializedPrimary(rec: Record<string, unknown>): Record<string, unknown> {
  const key = findPrimary(rec);
  const inner = key ? readReportJson(rec[key] as string)?.value : undefined;
  if (!key || !isPlainObject(inner)) return rec;
  const { [key]: _serialized, ...outer } = rec;
  return { ...inner, ...outer };
}

function readTruncation(rec: Record<string, unknown>): ReportTruncation | undefined {
  if (rec.truncated !== true) return undefined;
  return typeof rec.originalChars === "number" ? { originalChars: rec.originalChars } : {};
}

/** Combines truncation at the yield and inbox steps; the larger count is the original. */
export function mergeTruncation(
  a: ReportTruncation | undefined,
  b: ReportTruncation | undefined,
): ReportTruncation | undefined {
  if (!a || !b) return a ?? b;
  const originalChars = Math.max(a.originalChars ?? 0, b.originalChars ?? 0);
  return originalChars > 0 ? { originalChars } : {};
}

function sameText(a: string, b: string | undefined): boolean {
  return b !== undefined && a.replace(/\s+/g, " ") === b.trim().replace(/\s+/g, " ");
}

/** `title` is the heading already shown above the body, so an equal field is not repeated. */
export function buildStructuredReport(
  source: Record<string, unknown>,
  title?: string,
): StructuredReport {
  const rec = unwrapSerializedPrimary(source);
  const primaryKey = findPrimary(rec);
  const primaryText = primaryKey ? scalarText(rec[primaryKey]) : undefined;
  const omitted = isPlainObject(rec.omittedItems) ? rec.omittedItems : {};
  const truncation = readTruncation(rec);

  const fields = [...new Set([...Object.keys(rec), ...Object.keys(omitted)])].flatMap((key) => {
    if (key === primaryKey || META_KEYS.has(key)) return [];
    if (key === "title" || key === "message") {
      const text = scalarText(rec[key]);
      if (sameText(text, title) || sameText(text, primaryText)) return [];
    }
    const dropped = omitted[key];
    const field = buildField(key, rec[key], typeof dropped === "number" ? dropped : 0, 0);
    return field ? [field] : [];
  });

  return {
    ...(primaryText ? { primaryText } : {}),
    fields,
    ...(truncation ? { truncation } : {}),
  };
}

/** One-line text for a report without prose, e.g. `Exit code: 0 · Files: a.ts`. */
export function formatFieldsPreview(
  fields: readonly StructuredField[],
  t: TFunction,
  roleLabels?: RoleLabelLookup,
): string {
  return fields
    .flatMap((field) => {
      const label = formatFieldLabel(field.key, t);
      const value = (field.items ?? [field.value])
        .map((item) => formatFieldValue(field.key, item, t, roleLabels))
        .filter(Boolean)
        .join(t("agentHub.waitingList.separator"));
      const count = (field.nested?.length ?? 0) + (field.omitted ?? 0);
      const shown = value || t("stream.inboxReport.entryCount", { count });
      return label ? [t("stream.inboxReport.labelValue", { label, value: shown })] : [];
    })
    .join(" · ");
}
