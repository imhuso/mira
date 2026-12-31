import pluginReadme from "../README.md" with { type: "text" };
import pluginReadmeZh from "../README.zh-CN.md" with { type: "text" };
import en from "../locales/en.json";
import zhCN from "../locales/zh-CN.json";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { definePlugin, type PluginManifest } from "@mira/kernel";
import {
  MEMORY_PROVIDER_EXTENSION_POINT,
  type Memory,
  type MemoryProvider,
  type MemoryRetainItem,
  type MemoryScope,
} from "@mira/memory-api";
import { z } from "zod";

export const memoryFileSettingsSchema = z.object({});

export type MemoryFileSettings = z.output<typeof memoryFileSettingsSchema>;

export interface MemoryFilePluginOptions {
  readonly miraHomeDir?: string;
  readonly now?: () => Date;
}

const BULLET_LINE_RE = /^\s*[-*]\s+(.+?)\s*$/;
const TRAILING_DATE_RE = /^(.*?)\s*[（(](\d{4}-\d{2}-\d{2})[）)]\s*$/;

function formatDate(d: Date): string {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function contentHashId(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, 12);
}

function resolveMiraHomeDir(): string {
  return process.env.MIRA_HOME?.trim() || path.join(os.homedir(), ".mira");
}

export function globalMemoryFilePath(miraHomeDir?: string): string {
  const base = miraHomeDir ?? resolveMiraHomeDir();
  return path.join(base, "memory", "MEMORY.md");
}

export function projectMemoryFilePath(rootPath: string): string {
  return path.join(path.resolve(rootPath), ".mira", "memory", "MEMORY.md");
}

function isOutsideBase(baseDir: string, targetPath: string): boolean {
  const rel = path.relative(baseDir, targetPath);
  return !rel || rel === ".." || /^\.\.(?:[\\/]|$)/.test(rel) || path.isAbsolute(rel);
}

function resolveCanonicalWithMissing(targetPath: string, depth = 0): string {
  if (depth > 32) {
    throw new Error(`Too many levels of symbolic links: ${targetPath}`);
  }
  const resolved = path.resolve(targetPath);
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        throw err;
      }
      // Catch dangling symlinks so multi-hop links cannot mask an escape target.
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) {
          const dest = path.resolve(path.dirname(cursor), fs.readlinkSync(cursor));
          const resolvedDest = resolveCanonicalWithMissing(dest, depth + 1);
          return tail.length > 0
            ? path.join(resolvedDest, ...tail.reverse())
            : resolvedDest;
        }
      } catch (lstatErr) {
        const lstatCode = (lstatErr as NodeJS.ErrnoException)?.code;
        if (lstatCode !== "ENOENT" && lstatCode !== "ENOTDIR") {
          throw lstatErr;
        }
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        return resolved;
      }
      tail.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

function assertPathWithinBase(
  baseDir: string,
  targetPath: string,
  errorMessage: string,
): void {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (isOutsideBase(resolvedBase, resolvedTarget)) {
    throw new Error(errorMessage);
  }
  const realBase = resolveCanonicalWithMissing(resolvedBase);
  const rel = path.relative(resolvedBase, resolvedTarget);
  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = resolvedBase;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        break;
      }
      throw err;
    }
    if (stat.isSymbolicLink()) {
      let realTarget: string;
      try {
        realTarget = resolveCanonicalWithMissing(cursor);
      } catch {
        throw new Error(errorMessage);
      }
      if (isOutsideBase(realBase, realTarget)) {
        throw new Error(errorMessage);
      }
    }
  }
}

export function resolveFilePathForScope(
  scope: MemoryScope,
  miraHomeDir: string,
): string {
  if (scope.kind === "global") {
    return globalMemoryFilePath(miraHomeDir);
  }
  if (scope.rootPath && scope.rootPath.trim().length > 0) {
    return projectMemoryFilePath(scope.rootPath);
  }
  const rawKey = scope.key.trim();
  if (
    !rawKey ||
    rawKey === "." ||
    rawKey === ".." ||
    rawKey.includes("/") ||
    rawKey.includes("\\") ||
    rawKey.includes("\0")
  ) {
    throw new Error(`Invalid memory scope key: ${scope.key}`);
  }
  const safeKey = rawKey.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safeKey || safeKey === "." || safeKey === ".." || /^\.+$/.test(safeKey)) {
    throw new Error(`Invalid memory scope key: ${scope.key}`);
  }
  const projectsBase = path.resolve(miraHomeDir, "memory", "projects");
  const keyDir = path.resolve(projectsBase, safeKey);
  const targetPath = path.resolve(keyDir, "MEMORY.md");
  const errorMessage = `Invalid memory scope key: ${scope.key}`;
  assertPathWithinBase(projectsBase, keyDir, errorMessage);
  assertPathWithinBase(keyDir, targetPath, errorMessage);
  return targetPath;
}

function readFileIfExists(filePath: string): string | null {
  try {
    if (!fs.existsSync(filePath)) {
      return null;
    }
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) {
      return null;
    }
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

interface ParsedEntry {
  readonly lineIndex: number;
  readonly memory: Memory;
}

function parseMarkdownMemories(raw: string): ParsedEntry[] {
  const lines = raw.split(/\r?\n/);
  const entries: ParsedEntry[] = [];
  const seenIds = new Map<string, number>();

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const match = BULLET_LINE_RE.exec(line);
    if (!match) {
      continue;
    }
    const body = match[1]!.trim();
    if (!body) {
      continue;
    }
    let content = body;
    let createdAt = "";
    const dateMatch = TRAILING_DATE_RE.exec(body);
    if (dateMatch) {
      content = dateMatch[1]!.trim();
      createdAt = dateMatch[2]!;
    }
    if (!content) {
      continue;
    }
    const baseId = contentHashId(content);
    const count = seenIds.get(baseId) ?? 0;
    seenIds.set(baseId, count + 1);
    const id = count === 0 ? baseId : `${baseId}-${count + 1}`;
    entries.push({
      lineIndex: i,
      memory: {
        id,
        content,
        createdAt,
      },
    });
  }

  return entries;
}

function appendBulletLines(filePath: string, linesToAppend: readonly string[]): void {
  if (linesToAppend.length === 0) {
    return;
  }
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const existing = readFileIfExists(filePath);
  const block = `${linesToAppend.join("\n")}\n`;
  if (existing === null || existing.length === 0) {
    fs.writeFileSync(filePath, block, "utf8");
    return;
  }
  const next = existing.endsWith("\n")
    ? `${existing}${block}`
    : `${existing}\n${block}`;
  fs.writeFileSync(filePath, next, "utf8");
}

export function createMemoryFileProvider(
  options: MemoryFilePluginOptions = {},
): MemoryProvider {
  const miraHomeDir = options.miraHomeDir ?? resolveMiraHomeDir();
  const now = options.now ?? (() => new Date());

  return {
    id: "file",
    label: "MEMORY.md",
    description:
      "默认最简记忆后端：使用 ~/.mira/memory/MEMORY.md 与 <项目根>/.mira/memory/MEMORY.md，纯 Markdown 列表，零模型调用。",
    capabilities: {
      recall: false,
      reflect: false,
      mentalModels: false,
      dedupe: false,
    },

    bankName(scope: MemoryScope): string {
      return resolveFilePathForScope(scope, miraHomeDir);
    },

    async retain(
      scope: MemoryScope,
      items: readonly MemoryRetainItem[],
    ): Promise<void> {
      const today = formatDate(now());
      const lines: string[] = [];
      for (const item of items) {
        const cleaned = item.content.replace(/\r?\n+/g, " ").trim();
        if (!cleaned) continue;
        const ctxSuffix =
          item.context && item.context.trim().length > 0
            ? ` [${item.context.replace(/\r?\n+/g, " ").trim()}]`
            : "";
        lines.push(`- ${cleaned}${ctxSuffix}（${today}）`);
      }
      const filePath = resolveFilePathForScope(scope, miraHomeDir);
      appendBulletLines(filePath, lines);
    },

    async recall(
      scope: MemoryScope,
      _query: string,
      _opts: { readonly limit: number; readonly signal: AbortSignal },
    ): Promise<readonly Memory[]> {
      const filePath = resolveFilePathForScope(scope, miraHomeDir);
      const raw = readFileIfExists(filePath);
      if (!raw) return [];
      // Return all entries; Core handles sorting/truncation by injectMaxChars.
      return parseMarkdownMemories(raw).map((e) => e.memory);
    },

    async list(
      scope: MemoryScope,
      opts: { readonly offset: number; readonly limit: number },
    ): Promise<readonly Memory[]> {
      const filePath = resolveFilePathForScope(scope, miraHomeDir);
      const raw = readFileIfExists(filePath);
      if (!raw) return [];
      const all = parseMarkdownMemories(raw).map((e) => e.memory);
      const start = Math.max(0, opts.offset);
      const end = opts.limit > 0 ? start + opts.limit : all.length;
      return all.slice(start, end);
    },

    async forget(scope: MemoryScope, id: string): Promise<void> {
      const filePath = resolveFilePathForScope(scope, miraHomeDir);
      const raw = readFileIfExists(filePath);
      if (raw === null) return;
      const entries = parseMarkdownMemories(raw);
      let target = entries.find((e) => e.memory.id === id);
      if (!target && /^\d+$/.test(id.trim())) {
        const oneBasedLine = Number.parseInt(id.trim(), 10);
        target = entries.find((e) => e.lineIndex === oneBasedLine - 1);
      }
      if (!target) return;
      const lines = raw.split(/\r?\n/);
      lines.splice(target.lineIndex, 1);
      fs.writeFileSync(filePath, lines.join("\n"), "utf8");
    },
  };
}

export function createMemoryFilePlugin(
  options: MemoryFilePluginOptions = {},
): PluginManifest<typeof memoryFileSettingsSchema> {
  return definePlugin({
    id: "memory-file",
    name: en.name,
    description: en.description,
    version: "0.1.0",
    author: "Mira",
    builtin: true,
    extensionPoints: [MEMORY_PROVIDER_EXTENSION_POINT],
    readme: pluginReadme,
    locales: { en, "zh-CN": { ...zhCN, readme: pluginReadmeZh } },
    api: "^1",
    essential: true,
    settings: memoryFileSettingsSchema,
    apply(ctx) {
      const provider = createMemoryFileProvider(options);
      ctx.contribute(MEMORY_PROVIDER_EXTENSION_POINT, provider);
    },
  });
}

export const memoryFilePlugin: PluginManifest<typeof memoryFileSettingsSchema> =
  createMemoryFilePlugin();
