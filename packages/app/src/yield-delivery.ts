/**
 * A subagent's full `yield` payload stays in its agent record; only the copy
 * handed to the lead (inbox result, `wait` reply) is trimmed to `team.watch.replyMaxChars`
 * and points back at `agent://<id>` for the rest. Nothing is written to disk.
 */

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

function trimStringsRecursively(value: unknown, maxStrLen: number): unknown {
  if (typeof value === "string") {
    return value.length > maxStrLen ? `${value.slice(0, maxStrLen)}…` : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => trimStringsRecursively(item, maxStrLen));
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = trimStringsRecursively(v, maxStrLen);
    }
    return out;
  }
  return value;
}

/**
 * Lead-facing view of a yield payload: unchanged when within `budget`, otherwise a
 * structure-preserving trim, or a summary envelope when trimming is not enough.
 * Over-budget views carry `truncated`, `fullResult` (`agent://<id>`) and `originalChars`.
 */
export function yieldDeliveryView(data: unknown, budget: number | undefined, agentId: string): unknown {
  if (budget === undefined || budget <= 0 || data === undefined) return data;
  const serialized = serializeYieldText(data);
  const originalChars = serialized.length;
  if (originalChars <= budget) return data;

  const meta = { truncated: true, fullResult: `agent://${agentId}`, originalChars };
  const trimmed = trimStringsRecursively(data, Math.max(160, Math.floor(budget / 3)));
  const candidate = isPlainObject(trimmed)
    ? { ...trimmed, ...meta }
    : { summary: serializeYieldText(trimmed), ...meta };
  if (serializeYieldText(candidate).length <= budget) return candidate;

  const overhead = serializeYieldText({ summary: "", ...meta }).length;
  return { summary: serialized.slice(0, Math.max(0, budget - overhead)), ...meta };
}
