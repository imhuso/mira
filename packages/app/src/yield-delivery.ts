/**
 * A subagent's full `yield` payload stays in its agent record; only the copy
 * handed to the lead (inbox result, `wait` reply) is trimmed to `team.watch.replyMaxChars`
 * and points back at `agent://<id>` for the rest. Nothing is written to disk.
 */

const PRIORITY_TEXT_KEYS = ["summary", "result", "output", "message", "error"] as const;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function serializeYieldText(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data) ?? String(data);
  } catch {
    return String(data);
  }
}

function trimString(value: string, maxStrLen: number): string {
  if (maxStrLen <= 0) return "";
  if (value.length <= maxStrLen) return value;
  if (maxStrLen === 1) return "…";
  return `${value.slice(0, maxStrLen - 1)}…`;
}

function trimValueAtLimits(
  value: unknown,
  maxStrLen: number,
  maxArrayLen: number,
  maxDepth: number,
  depth = 0,
  omitted?: Record<string, number>,
  fieldKey?: string,
): unknown {
  if (typeof value === "string") {
    return trimString(value, maxStrLen);
  }
  if (Array.isArray(value)) {
    const keep = Math.max(0, maxArrayLen);
    if (value.length > keep && omitted && fieldKey) {
      omitted[fieldKey] = (omitted[fieldKey] ?? 0) + (value.length - keep);
    }
    if (depth >= maxDepth) return [];
    return value
      .slice(0, keep)
      .map((item) => trimValueAtLimits(item, maxStrLen, maxArrayLen, maxDepth, depth + 1));
  }
  if (isPlainObject(value)) {
    if (depth >= maxDepth) {
      const kept: Record<string, unknown> = {};
      for (const key of PRIORITY_TEXT_KEYS) {
        if (typeof value[key] === "string") {
          kept[key] = trimString(value[key] as string, maxStrLen);
        }
      }
      return kept;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = trimValueAtLimits(v, maxStrLen, maxArrayLen, maxDepth, depth + 1, omitted, k);
    }
    return out;
  }
  return value;
}

/**
 * Structurally trims a JSON value to fit within `budget` characters while keeping it
 * valid JSON. Prioritizes text fields (`summary`, `result`, `output`, `message`, `error`),
 * shortens arrays (recording dropped counts in `omittedItems`), and reduces deep nesting last.
 */
export function trimJsonValueStructurally(
  data: unknown,
  budget: number,
  meta: Record<string, unknown> = {},
): Record<string, unknown> {
  const safeBudget = Math.max(0, Math.floor(budget));
  const fits = (obj: Record<string, unknown>): boolean =>
    serializeYieldText(obj).length <= safeBudget;

  const base: Record<string, unknown> = isPlainObject(data)
    ? data
    : Array.isArray(data)
      ? { items: data }
      : { summary: serializeYieldText(data) };

  // Progressive tightening steps: trim strings, shorten arrays, then lower max depth.
  const schedules: Array<{ str: number; arr: number; depth: number }> = [
    { str: Math.max(160, Math.floor(safeBudget / 3)), arr: 20, depth: 6 },
    { str: Math.max(120, Math.floor(safeBudget / 4)), arr: 10, depth: 4 },
    { str: Math.max(80, Math.floor(safeBudget / 6)), arr: 5, depth: 3 },
    { str: Math.max(48, Math.floor(safeBudget / 10)), arr: 3, depth: 2 },
    { str: 32, arr: 1, depth: 1 },
    { str: 16, arr: 0, depth: 1 },
  ];

  for (const step of schedules) {
    const omitted: Record<string, number> = {};
    const trimmed = trimValueAtLimits(base, step.str, step.arr, step.depth, 0, omitted) as Record<
      string,
      unknown
    >;
    const candidate: Record<string, unknown> = {
      ...trimmed,
      ...meta,
      ...(Object.keys(omitted).length > 0 ? { omittedItems: omitted } : {}),
    };
    if (fits(candidate)) return candidate;
  }

  // Last resort: keep only priority text fields, shortened to fit alongside metadata.
  for (const key of PRIORITY_TEXT_KEYS) {
    const val = base[key];
    if (typeof val !== "string") continue;
    const overhead = serializeYieldText({ [key]: "", ...meta }).length;
    const avail = Math.max(0, safeBudget - overhead);
    const candidate: Record<string, unknown> = { [key]: trimString(val, avail), ...meta };
    if (fits(candidate)) return candidate;
  }

  // Tiny budget fallback: always return a valid plain object with metadata.
  const overhead = serializeYieldText({ ...meta }).length;
  if (safeBudget >= overhead) return { ...meta };
  return { ...meta };
}

/**
 * Lead-facing view of a yield payload: unchanged when within `budget`, otherwise a
 * structure-preserving trim that always returns a valid plain object.
 * Over-budget views carry `truncated`, `fullResult` (`agent://<id>`) and `originalChars`.
 */
export function yieldDeliveryView(data: unknown, budget: number | undefined, agentId: string): unknown {
  if (budget === undefined || budget <= 0 || data === undefined) return data;
  const serialized = serializeYieldText(data);
  const originalChars = serialized.length;
  if (originalChars <= budget) return data;

  const meta = { truncated: true, fullResult: `agent://${agentId}`, originalChars };
  return trimJsonValueStructurally(data, budget, meta);
}

/**
 * Truncates an inbox item body to `limit` characters. When the body is raw JSON or a
 * fenced JSON block, trims it structurally so the delivered JSON stays parseable.
 */
export function trimBodyStructurally(
  body: string,
  limit: number,
): { readonly text: string; readonly truncated: boolean; readonly originalChars: number } {
  const originalChars = body.length;
  if (originalChars <= limit) {
    return { text: body, truncated: false, originalChars };
  }

  const trimmed = body.trim();
  const fenceMatch = /^```(json)?\s*\n([\s\S]*?)\n```$/i.exec(trimmed);
  const jsonCandidate = fenceMatch ? fenceMatch[2]!.trim() : trimmed;
  if (jsonCandidate.startsWith("{") || jsonCandidate.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(jsonCandidate);
      const innerLimit = fenceMatch ? Math.max(0, limit - 12) : limit;
      const reduced = trimJsonValueStructurally(parsed, innerLimit, {
        truncated: true,
        originalChars,
      });
      const jsonText = JSON.stringify(reduced);
      return {
        text: fenceMatch ? `\`\`\`json\n${jsonText}\n\`\`\`` : jsonText,
        truncated: true,
        originalChars,
      };
    } catch {
      // Not valid JSON; fall through to prose trimming.
    }
  }

  return {
    text: body.slice(0, limit).trimEnd(),
    truncated: true,
    originalChars,
  };
}
