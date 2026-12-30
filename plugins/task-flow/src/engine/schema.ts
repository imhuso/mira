import type { FlowJsonSchema } from "@mira/flow-api";

export interface SchemaValidationOptions {
  /** Skip type checks for string template placeholders (used at create time). */
  readonly allowPlaceholders?: boolean;
}

const PLACEHOLDER_RE = /\{\{\s*[a-zA-Z0-9_.-]+\s*\}\}/;

function isPlaceholderString(value: unknown): boolean {
  return typeof value === "string" && PLACEHOLDER_RE.test(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates a value against a FlowJsonSchema subset.
 * Returns a list of human-readable error strings (empty when valid).
 */
export function validateAgainstSchema(
  value: unknown,
  schema: FlowJsonSchema,
  path: string,
  options: SchemaValidationOptions = {},
): string[] {
  if (options.allowPlaceholders && isPlaceholderString(value)) {
    return [];
  }

  const errors: string[] = [];

  if (schema.enum !== undefined) {
    if (!schema.enum.includes(value as string | number | boolean)) {
      errors.push(`${path} must be one of [${schema.enum.map(String).join(", ")}]`);
      return errors;
    }
  }

  switch (schema.type) {
    case "object": {
      if (!isPlainObject(value)) {
        errors.push(`${path} must be an object`);
        return errors;
      }
      const props = schema.properties ?? {};
      for (const reqKey of schema.required ?? []) {
        if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined) {
          errors.push(`${path}.${reqKey} is required`);
        }
      }
      for (const [k, v] of Object.entries(value)) {
        if (v === undefined) continue;
        const propSchema = Object.hasOwn(props, k) ? props[k] : undefined;
        if (propSchema) {
          errors.push(...validateAgainstSchema(v, propSchema, `${path}.${k}`, options));
        } else if (schema.additionalProperties === false) {
          errors.push(`${path}.${k} is not allowed`);
        } else if (isPlainObject(schema.additionalProperties)) {
          errors.push(
            ...validateAgainstSchema(
              v,
              schema.additionalProperties as FlowJsonSchema,
              `${path}.${k}`,
              options,
            ),
          );
        }
      }
      return errors;
    }
    case "array": {
      if (!Array.isArray(value)) {
        errors.push(`${path} must be an array`);
        return errors;
      }
      if (schema.items) {
        for (let i = 0; i < value.length; i++) {
          errors.push(
            ...validateAgainstSchema(value[i], schema.items, `${path}[${i}]`, options),
          );
        }
      }
      return errors;
    }
    case "string": {
      if (typeof value !== "string") {
        errors.push(`${path} must be a string`);
      }
      return errors;
    }
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) {
        errors.push(`${path} must be a finite number`);
      }
      return errors;
    }
    case "integer": {
      if (typeof value !== "number" || !Number.isInteger(value)) {
        errors.push(`${path} must be an integer`);
      }
      return errors;
    }
    case "boolean": {
      if (typeof value !== "boolean") {
        errors.push(`${path} must be a boolean`);
      }
      return errors;
    }
    case "null": {
      if (value !== null) {
        errors.push(`${path} must be null`);
      }
      return errors;
    }
    default:
      return errors;
  }
}
