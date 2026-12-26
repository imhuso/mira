import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { CapabilitySource } from "@mira/tool-api";
import type { ContextConfig } from "./config/index.ts";
import { DEFAULT_MIRA_HOME_DIR } from "./mira-config.ts";

export type ContextLayerKind =
  | "compat-global"
  | "global"
  | "project"
  | "compat-project"
  | "plugin";

export interface ContextListEntry {
  readonly path: string;
  readonly canonicalPath: string;
  readonly layer: ContextLayerKind;
  readonly source: CapabilitySource;
  readonly sourceLabel: string;
  readonly chars: number;
  readonly content: string;
  readonly referencedFrom?: string;
}

export interface ContextSkippedEntry {
  readonly path: string;
  readonly layer: Exclude<ContextLayerKind, "plugin">;
  readonly reason: "disabled" | "duplicate" | "empty" | "missing_reference";
  readonly detail?: string;
  readonly referencedPath?: string;
  readonly chars?: number;
  readonly content?: string;
}

export interface ContextDiscoveryResult {
  readonly cwd: string | null;
  readonly files: readonly ContextListEntry[];
  readonly skipped: readonly ContextSkippedEntry[];
  readonly totalChars: number;
}

export interface DiscoverContextOptions {
  readonly cwd?: string;
  readonly homeDir?: string;
  readonly miraHomeDir?: string;
  readonly config?: ContextConfig;
  /**
   * When false, skips scanning project `AGENTS.md` directly (e.g. if a plugin
   * explicitly disabled `agentsMd` scanning). Defaults to true.
   */
  readonly includeProjectAgentsMd?: boolean;
}

const DEFAULT_CONTEXT_CONFIG: ContextConfig = {
  global: { enabled: true },
  compat: {
    claudeGlobal: true,
    claudeProject: true,
  },
};

const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const DISABLE_CLAUDE_COMPAT_DIRECTIVE_RE =
  /<!--\s*mira:disable-claude-compat\s*-->/i;
const SINGLE_LINE_AT_REF_RE = /^@([^\s]+\.md)$/i;

export function canonicalizeContextPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  try {
    return fs.realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function findGitRepoRoot(startDir: string): string {
  let cursor = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(cursor, ".git"))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      return path.resolve(startDir);
    }
    cursor = parent;
  }
}

export function listDirsFromGitRootToCwd(cwd: string): readonly string[] {
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    return [];
  }
  const boundaryRoot = findGitRepoRoot(resolvedCwd);
  const dirs: string[] = [];
  let cursor = resolvedCwd;
  while (true) {
    dirs.push(cursor);
    if (cursor === boundaryRoot) {
      break;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  dirs.reverse();
  return dirs;
}

function readExistingFile(filePath: string): {
  readonly exists: boolean;
  readonly content: string;
} {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return { exists: false, content: "" };
    }
    return { exists: true, content: fs.readFileSync(filePath, "utf8") };
  } catch {
    return { exists: false, content: "" };
  }
}

function stripHostHtmlComments(raw: string): string {
  return raw.replace(HTML_COMMENT_RE, "").replace(/\n{3,}/g, "\n\n").trim();
}

function isWithinBoundary(targetPath: string, boundaryRoot: string): boolean {
  const rel = path.relative(boundaryRoot, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Discovers global and project context files in deterministic priority order:
 * 1. `~/.claude/CLAUDE.md` (lowest-priority read-only global compat)
 * 2. `~/.mira/AGENTS.md` (Mira native global prompt)
 * 3. Project chain from git repo root down to `cwd` (outer-to-inner):
 *    - `AGENTS.md`
 *    - `CLAUDE.md` and `.claude/CLAUDE.md` (with single-line `@relative/path.md`
 *      resolution and canonical realpath deduplication)
 */
export function discoverContextFiles(
  options: DiscoverContextOptions = {},
): ContextDiscoveryResult {
  const cfg = options.config ?? DEFAULT_CONTEXT_CONFIG;
  const miraHomeDir = options.miraHomeDir ?? DEFAULT_MIRA_HOME_DIR;
  const homeDir = options.homeDir ?? os.homedir();
  const resolvedCwd =
    options.cwd && options.cwd.trim().length > 0
      ? path.resolve(options.cwd)
      : undefined;

  const files: ContextListEntry[] = [];
  const skipped: ContextSkippedEntry[] = [];
  const seenCanonical = new Set<string>();

  const miraGlobalPath = path.join(miraHomeDir, "AGENTS.md");
  const miraGlobalRead = readExistingFile(miraGlobalPath);
  const globalDisablesClaudeCompat =
    miraGlobalRead.exists &&
    DISABLE_CLAUDE_COMPAT_DIRECTIVE_RE.test(miraGlobalRead.content);

  // 1. ~/.claude/CLAUDE.md (lowest-priority global compat)
  const claudeGlobalPath = path.join(homeDir, ".claude", "CLAUDE.md");
  const claudeGlobalRead = readExistingFile(claudeGlobalPath);
  if (claudeGlobalRead.exists) {
    if (!cfg.compat.claudeGlobal || globalDisablesClaudeCompat) {
      const cleaned = stripHostHtmlComments(claudeGlobalRead.content);
      skipped.push({
        path: claudeGlobalPath,
        layer: "compat-global",
        reason: "disabled",
        detail: globalDisablesClaudeCompat
          ? "Disabled by ~/.mira/AGENTS.md directive"
          : "Disabled by context.compat.claudeGlobal",
        ...(cleaned ? { chars: cleaned.length, content: cleaned } : {}),
      });
    } else {
      const cleaned = stripHostHtmlComments(claudeGlobalRead.content);
      if (!cleaned) {
        skipped.push({
          path: claudeGlobalPath,
          layer: "compat-global",
          reason: "empty",
        });
      } else {
        const canon = canonicalizeContextPath(claudeGlobalPath);
        if (seenCanonical.has(canon)) {
          skipped.push({
            path: claudeGlobalPath,
            layer: "compat-global",
            reason: "duplicate",
          });
        } else {
          seenCanonical.add(canon);
          files.push({
            path: claudeGlobalPath,
            canonicalPath: canon,
            layer: "compat-global",
            source: "compat",
            sourceLabel: "Claude Global (~/.claude/CLAUDE.md)",
            chars: cleaned.length,
            content: cleaned,
          });
        }
      }
    }
  }

  // 2. ~/.mira/AGENTS.md (Mira native global prompt, before project AGENTS.md)
  if (miraGlobalRead.exists) {
    if (!cfg.global.enabled) {
      skipped.push({
        path: miraGlobalPath,
        layer: "global",
        reason: "disabled",
        detail: "Disabled by context.global.enabled",
      });
    } else if (miraGlobalRead.content.trim().length === 0) {
      skipped.push({
        path: miraGlobalPath,
        layer: "global",
        reason: "empty",
      });
    } else {
      const canon = canonicalizeContextPath(miraGlobalPath);
      if (seenCanonical.has(canon)) {
        skipped.push({
          path: miraGlobalPath,
          layer: "global",
          reason: "duplicate",
        });
      } else {
        seenCanonical.add(canon);
        files.push({
          path: miraGlobalPath,
          canonicalPath: canon,
          layer: "global",
          source: "global",
          sourceLabel: "Global (~/.mira/AGENTS.md)",
          chars: miraGlobalRead.content.length,
          content: miraGlobalRead.content,
        });
      }
    }
  }

  // 3. Project chain: git repo root -> cwd (outer-to-inner)
  if (resolvedCwd && fs.existsSync(resolvedCwd)) {
    const dirs = listDirsFromGitRootToCwd(resolvedCwd);
    const boundaryRoot = dirs[0] ?? resolvedCwd;
    const includeProjectAgentsMd = options.includeProjectAgentsMd !== false;

    // 3a. Native project AGENTS.md files first so canonical paths are claimed
    //     before CLAUDE.md `@AGENTS.md` references are expanded.
    const projectEntriesByDir = new Map<string, ContextListEntry[]>();

    for (const dir of dirs) {
      const dirEntries: ContextListEntry[] = [];
      projectEntriesByDir.set(dir, dirEntries);

      if (includeProjectAgentsMd) {
        const agentsPath = path.join(dir, "AGENTS.md");
        const read = readExistingFile(agentsPath);
        if (read.exists) {
          if (read.content.trim().length === 0) {
            skipped.push({
              path: agentsPath,
              layer: "project",
              reason: "empty",
            });
          } else {
            const canon = canonicalizeContextPath(agentsPath);
            if (seenCanonical.has(canon)) {
              skipped.push({
                path: agentsPath,
                layer: "project",
                reason: "duplicate",
              });
            } else {
              seenCanonical.add(canon);
              dirEntries.push({
                path: agentsPath,
                canonicalPath: canon,
                layer: "project",
                source: "project",
                sourceLabel: "AGENTS.md",
                chars: read.content.length,
                content: read.content,
              });
            }
          }
        }
      }
    }

    // 3b. Project CLAUDE.md and .claude/CLAUDE.md with `@relative/path.md` resolution
    const processClaudeFile = (
      claudePath: string,
      dirEntries: ContextListEntry[],
      referencedFrom?: string,
    ): void => {
      const read = readExistingFile(claudePath);
      if (!read.exists) return;

      if (!cfg.compat.claudeProject) {
        skipped.push({
          path: claudePath,
          layer: "compat-project",
          reason: "disabled",
          detail: "Disabled by context.compat.claudeProject",
        });
        return;
      }

      const canon = canonicalizeContextPath(claudePath);
      if (seenCanonical.has(canon)) {
        skipped.push({
          path: claudePath,
          layer: "compat-project",
          reason: "duplicate",
          ...(referencedFrom ? { detail: `Already loaded (referenced from ${referencedFrom})` } : {}),
        });
        return;
      }

      // Mark canonical path early to prevent circular @-reference loops
      seenCanonical.add(canon);

      const baseDir = path.dirname(claudePath);
      const keptLines: string[] = [];
      let hadDeduplicatedRef = false;
      let lastDeduplicatedTarget: string | undefined;

      for (const rawLine of read.content.split(/\r?\n/)) {
        const trimmed = rawLine.trim();
        const refMatch = SINGLE_LINE_AT_REF_RE.exec(trimmed);
        if (!refMatch) {
          keptLines.push(rawLine);
          continue;
        }
        const relTarget = refMatch[1]!;
        const resolvedTarget = path.resolve(baseDir, relTarget);
        if (!isWithinBoundary(resolvedTarget, boundaryRoot)) {
          skipped.push({
            path: claudePath,
            layer: "compat-project",
            reason: "missing_reference",
            referencedPath: resolvedTarget,
            detail: `Reference "@${relTarget}" escapes repository root`,
          });
          continue;
        }
        const targetRead = readExistingFile(resolvedTarget);
        if (!targetRead.exists) {
          skipped.push({
            path: claudePath,
            layer: "compat-project",
            reason: "missing_reference",
            referencedPath: resolvedTarget,
            detail: `Referenced file "@${relTarget}" not found`,
          });
          continue;
        }
        const targetCanon = canonicalizeContextPath(resolvedTarget);
        if (seenCanonical.has(targetCanon)) {
          hadDeduplicatedRef = true;
          lastDeduplicatedTarget = targetCanon;
          skipped.push({
            path: resolvedTarget,
            layer: "compat-project",
            reason: "duplicate",
            referencedPath: targetCanon,
            detail: `Deduplicated "@${relTarget}" from ${path.basename(claudePath)}`,
          });
          continue;
        }
        // Expand non-duplicate referenced markdown file
        processClaudeFile(resolvedTarget, dirEntries, claudePath);
      }

      const remainingBody = keptLines.join("\n").trim();
      if (!remainingBody) {
        skipped.push({
          path: claudePath,
          layer: "compat-project",
          reason: hadDeduplicatedRef ? "duplicate" : "empty",
          ...(lastDeduplicatedTarget
            ? {
                referencedPath: lastDeduplicatedTarget,
                detail: "Only contained already-loaded @references",
              }
            : {}),
        });
        return;
      }

      dirEntries.push({
        path: claudePath,
        canonicalPath: canon,
        layer: "compat-project",
        source: "compat",
        sourceLabel: referencedFrom
          ? `CLAUDE.md (@ref)`
          : claudePath.endsWith(path.join(".claude", "CLAUDE.md"))
            ? ".claude/CLAUDE.md"
            : "CLAUDE.md",
        chars: remainingBody.length,
        content: remainingBody,
        ...(referencedFrom ? { referencedFrom } : {}),
      });
    };

    for (const dir of dirs) {
      const dirEntries = projectEntriesByDir.get(dir)!;
      processClaudeFile(path.join(dir, "CLAUDE.md"), dirEntries);
      processClaudeFile(path.join(dir, ".claude", "CLAUDE.md"), dirEntries);
      files.push(...dirEntries);
    }
  }

  const totalChars = files.reduce((sum, f) => sum + f.chars, 0);
  return {
    cwd: resolvedCwd ?? null,
    files,
    skipped,
    totalChars,
  };
}
