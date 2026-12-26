import * as fs from "node:fs";
import * as path from "node:path";
import type { PermissionMode } from "@mira/runtime-api";
import { resolveMiraHomeDir } from "./mira-config.ts";

export type SubagentEffort = "low" | "medium" | "high";

const PERMISSION_RANK: Readonly<Record<PermissionMode, number>> = {
  review: 0,
  default: 1,
  auto: 2,
  turbo: 3,
};

/**
 * Clamp child permission mode so it can never exceed the parent session's permission level.
 */
export function clampSubagentPermissionMode(
  requested: PermissionMode | undefined,
  parent: PermissionMode,
): PermissionMode {
  if (!requested) return parent;
  return PERMISSION_RANK[requested] <= PERMISSION_RANK[parent]
    ? requested
    : parent;
}

/**
 * Load a role prompt markdown file from workspace `.mira/roles/`, `.mira/agents/`,
 * `agents/`, or user `~/.mira/roles/` / `~/.mira/agents/`.
 */
export function loadRolePrompt(role: string, cwd: string): string | undefined {
  const safe = role.trim().replace(/[^a-zA-Z0-9._-]/g, "");
  if (!safe) return undefined;
  const miraHome = resolveMiraHomeDir();
  const candidates = [
    path.join(cwd, ".mira", "roles", `${safe}.md`),
    path.join(cwd, ".mira", "agents", `${safe}.md`),
    path.join(cwd, "agents", `${safe}.md`),
    path.join(miraHome, "roles", `${safe}.md`),
    path.join(miraHome, "agents", `${safe}.md`),
  ];
  for (const file of candidates) {
    try {
      if (fs.existsSync(file) && fs.statSync(file).isFile()) {
        const content = fs.readFileSync(file, "utf8").trim();
        if (content.length > 0) return content;
      }
    } catch {
      // continue
    }
  }
  return undefined;
}
