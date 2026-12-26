const SUBAGENT_SCHEMA_MARKER =
  "\n\n# Required Output Schema\n\nDeliver `yield.data` (or your final JSON output) strictly matching this schema:\n```json\n";
const SUBAGENT_TASK_HEADER = "# Task\n\n";
const SUBAGENT_CONTEXT_HEADER = "# Context\n\n";
const SUBAGENT_CONTEXT_TASK_SEP = "\n\n# Task\n\n";
const SUBAGENT_SOLUTION_SPACE_SEP = "\n\n# Solution Space\n\n";

/**
 * Strips the synthetic `# Context` / `# Task` / `# Solution Space` /
 * `# Required Output Schema` wrapper emitted by legacy subagent dispatch
 * so UI bubbles, turn previews, and copy actions display only the clean task.
 */
export function stripSubagentPromptBoilerplate(raw: string): string {
  if (!raw.includes("# Task")) return raw;
  const normalized = raw.includes("\r\n") ? raw.replace(/\r\n/g, "\n") : raw;
  if (!normalized.includes(SUBAGENT_TASK_HEADER)) return raw;

  let body = normalized.trimEnd();
  let matchedEnvelope = false;

  const schemaIdx = body.lastIndexOf(SUBAGENT_SCHEMA_MARKER);
  if (schemaIdx >= 0 && body.endsWith("```")) {
    const jsonStart = schemaIdx + SUBAGENT_SCHEMA_MARKER.length;
    const closingFence = body.indexOf("\n```", jsonStart);
    if (closingFence === body.length - 4) {
      body = body.slice(0, schemaIdx);
      matchedEnvelope = true;
    }
  }

  let afterTask: string | undefined;
  if (body.startsWith(SUBAGENT_TASK_HEADER)) {
    afterTask = body.slice(SUBAGENT_TASK_HEADER.length);
  } else if (body.startsWith(SUBAGENT_CONTEXT_HEADER)) {
    const taskSepIdx = body.indexOf(
      SUBAGENT_CONTEXT_TASK_SEP,
      SUBAGENT_CONTEXT_HEADER.length,
    );
    if (taskSepIdx >= 0) {
      afterTask = body.slice(taskSepIdx + SUBAGENT_CONTEXT_TASK_SEP.length);
      matchedEnvelope = true;
    }
  }

  if (afterTask === undefined) {
    return raw;
  }

  const solIdx = afterTask.indexOf(SUBAGENT_SOLUTION_SPACE_SEP);
  if (solIdx >= 0) {
    afterTask = afterTask.slice(0, solIdx);
    matchedEnvelope = true;
  }

  if (!matchedEnvelope) {
    return raw;
  }

  const cleaned = afterTask.trim();
  return cleaned.length > 0 ? cleaned : raw;
}
