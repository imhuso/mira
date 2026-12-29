import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

/** Claude Code placeholders for pasted text and images: not words the user typed. */
const PLACEHOLDER = /\[(?:Pasted text|Image) #\d+[^\]]*\]/g;
/** Prompts that carry a credential are left out as a whole. */
const CREDENTIAL = /(?:api[_-]?key|secret|token|password|passwd)\s*[:=]\s*\S/i;

/** The prompt histories of Claude Code and Codex on this computer. */
export function otherToolHistoryFiles(): string[] {
  const { CLAUDE_CONFIG_DIR, CODEX_HOME } = process.env;
  return [
    path.join(CLAUDE_CONFIG_DIR?.trim() || path.join(os.homedir(), ".claude"), "history.jsonl"),
    path.join(CODEX_HOME?.trim() || path.join(os.homedir(), ".codex"), "history.jsonl"),
  ];
}

/** Prompts in the order they were written. Files that do not exist or cannot be read are skipped. */
export function readOtherToolPrompts(files: readonly string[] = otherToolHistoryFiles()): string[] {
  const prompts: string[] = [];
  for (const file of files) {
    let content: string;
    try {
      content = fs.readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const line of content.split("\n")) {
      const text = promptOf(line);
      if (!text || text.startsWith("/") || CREDENTIAL.test(text)) continue;
      const prompt = text.replace(PLACEHOLDER, " ").trim();
      if (prompt) prompts.push(prompt);
    }
  }
  return prompts;
}

/** Claude Code writes `display`, Codex writes `text`. The last line may be cut off mid-write. */
function promptOf(line: string): string | undefined {
  if (!line.trim()) return undefined;
  try {
    const record = JSON.parse(line) as { display?: unknown; text?: unknown } | null;
    const text = record?.display ?? record?.text;
    return typeof text === "string" ? text : undefined;
  } catch {
    return undefined;
  }
}
