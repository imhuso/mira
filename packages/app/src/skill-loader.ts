import * as fs from "node:fs";
import * as path from "node:path";
import type {
  CapabilitySource,
  ContextFileDescriptor,
  SkillDescriptor,
} from "@mira/tool-api";
import { parse as parseYaml } from "yaml";
import { discoverContextFiles } from "./context-loader.ts";
import { resolveLayeredConfigService } from "./parity-config.ts";

export interface ParsedSkillFrontmatter {
  readonly name: string;
  readonly description: string;
  readonly hide?: boolean;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/;
export const MAX_SKILL_DESCRIPTION_CHARS = 280;

function clampSkillDescription(
  raw: string,
  maxChars = MAX_SKILL_DESCRIPTION_CHARS,
): string {
  const collapsed = raw.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars - 3).trimEnd()}...`;
}

function extractFallbackDescription(body: string): string {
  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("```") || line.startsWith(">")) {
      continue;
    }
    return line.length > 240 ? `${line.slice(0, 237)}...` : line;
  }
  return "";
}

export function parseSkillMarkdown(
  content: string,
  fallbackName: string,
): ParsedSkillFrontmatter {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) {
    return {
      name: fallbackName,
      description: extractFallbackDescription(content),
    };
  }

  const frontmatterRaw = match[1] ?? "";
  const body = match[2] ?? "";

  let meta: Record<string, unknown> = {};
  try {
    const parsed = parseYaml(frontmatterRaw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      meta = parsed as Record<string, unknown>;
    }
  } catch (err) {
    console.warn(
      `[skill-loader] Invalid YAML frontmatter in skill "${fallbackName}"; using fallback metadata`,
      err,
    );
  }

  const name =
    typeof meta.name === "string" && meta.name.trim().length > 0
      ? meta.name.trim()
      : fallbackName;
  const description =
    typeof meta.description === "string" && meta.description.trim().length > 0
      ? clampSkillDescription(meta.description)
      : extractFallbackDescription(body);
  const hide = typeof meta.hide === "boolean" ? meta.hide : undefined;

  return {
    name,
    description,
    ...(hide !== undefined ? { hide } : {}),
  };
}

interface CachedSkillFileEntry {
  readonly mtimeMs: number;
  readonly size: number;
  readonly parsed: {
    readonly name: string;
    readonly description: string;
    readonly hide?: boolean;
  };
}

const skillFileParseCache = new Map<string, CachedSkillFileEntry>();
const MAX_SKILL_FILE_CACHE = 512;

export function discoverSkillsInDir(
  dir: string,
  source: CapabilitySource,
  sourceLabel?: string,
): SkillDescriptor[] {
  if (!dir || !fs.existsSync(dir)) {
    return [];
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (err) {
    console.warn(`[skill-loader] Failed to read skills directory "${dir}"`, err);
    return [];
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  const discovered: SkillDescriptor[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const baseDir = path.join(dir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = fs.statSync(baseDir).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) {
      continue;
    }

    const skillFile = path.join(baseDir, "SKILL.md");

    try {
      const stat = fs.statSync(skillFile);
      if (!stat.isFile()) {
        continue;
      }
      const cached = skillFileParseCache.get(skillFile);
      let parsed: CachedSkillFileEntry["parsed"];
      if (
        cached &&
        cached.mtimeMs === stat.mtimeMs &&
        cached.size === stat.size
      ) {
        parsed = cached.parsed;
      } else {
        const raw = fs.readFileSync(skillFile, "utf8");
        parsed = parseSkillMarkdown(raw, entry.name);
        if (skillFileParseCache.size >= MAX_SKILL_FILE_CACHE) {
          const oldest = skillFileParseCache.keys().next().value;
          if (oldest !== undefined) skillFileParseCache.delete(oldest);
        }
        skillFileParseCache.set(skillFile, {
          mtimeMs: stat.mtimeMs,
          size: stat.size,
          parsed,
        });
      }
      discovered.push({
        name: parsed.name,
        description: parsed.description,
        filePath: skillFile,
        baseDir,
        source,
        ...(sourceLabel ? { sourceLabel } : {}),
        ...(parsed.hide !== undefined ? { hide: parsed.hide } : {}),
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        console.warn(
          `[skill-loader] Skipping unreadable skill "${skillFile}"`,
          err,
        );
      }
    }
  }

  return discovered;
}

export function discoverAgentsMdFiles(
  cwd: string,
  _source: CapabilitySource = "compat",
  _sourceLabel = "AGENTS.md",
): ContextFileDescriptor[] {
  if (!cwd) {
    return [];
  }
  const resolvedCwd = path.resolve(cwd);
  if (!fs.existsSync(resolvedCwd)) {
    return [];
  }
  const contextCfg =
    resolveLayeredConfigService().getEffectiveConfig(resolvedCwd).context;
  const discovered = discoverContextFiles({
    cwd: resolvedCwd,
    config: contextCfg,
  });
  return discovered.files.map((f) => ({
    path: f.path,
    content: f.content,
    source: f.source,
    sourceLabel: f.sourceLabel,
  }));
}
