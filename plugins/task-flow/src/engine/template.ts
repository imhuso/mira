const EXACT_PLACEHOLDER_RE = /^\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}$/;
const ANY_PLACEHOLDER_RE = /\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g;
const FORBIDDEN_SEGMENTS = new Set(["__proto__", "constructor", "prototype"]);

function resolvePath(root: Record<string, unknown>, expr: string): unknown {
  const parts = expr.trim().split(".").filter(Boolean);
  let cur: unknown = root;
  for (const part of parts) {
    if (FORBIDDEN_SEGMENTS.has(part)) return undefined;
    if (cur === null || cur === undefined || typeof cur !== "object") {
      return undefined;
    }
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

/**
 * Renders a template value against an occurrence context.
 * When a string consists solely of a single `{{path}}` placeholder, the
 * resolved value's runtime type (number, boolean, array, object) is preserved.
 */
export function renderTemplateValue(
  value: unknown,
  context: Record<string, unknown>,
): unknown {
  if (typeof value === "string") {
    const exact = EXACT_PLACEHOLDER_RE.exec(value.trim());
    if (exact) {
      return resolvePath(context, exact[1]!);
    }
    return value.replace(ANY_PLACEHOLDER_RE, (_m, expr: string) => {
      const resolved = resolvePath(context, expr);
      if (resolved === undefined || resolved === null) return "";
      if (typeof resolved === "object") return JSON.stringify(resolved);
      return String(resolved);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => renderTemplateValue(item, context));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const rendered = renderTemplateValue(v, context);
      if (rendered !== undefined) {
        Object.defineProperty(out, k, {
          value: rendered,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return out;
  }
  return value;
}

export function renderTemplateArgs(
  args: Record<string, unknown> | undefined,
  context: Record<string, unknown>,
): Record<string, unknown> {
  if (!args) return {};
  return renderTemplateValue(args, context) as Record<string, unknown>;
}
