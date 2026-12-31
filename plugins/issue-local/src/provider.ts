import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  ISSUE_STATUSES,
  type IssueCloseReason,
  type IssueComment,
  type IssueCommentOptions,
  type IssueCreateInput,
  type IssueDetail,
  type IssueFilter,
  type IssueProvider,
  type IssueProviderCapabilities,
  type IssueScope,
  type IssueStatus,
  type IssueSummary,
  type IssueWritePatch,
  matchesIssueFilter,
  normalizeIssueLabels,
} from "@mira/issue-api";
import type { PluginContext } from "@mira/kernel";
import en from "../locales/en.json";

export type IssueLocalTranslate = PluginContext["t"];

const EN_MESSAGES: Readonly<Record<string, string>> = en.messages;

const defaultIssueLocalT: IssueLocalTranslate = (key, params) => {
  const template = EN_MESSAGES[key] ?? key;
  if (!params) return template;
  return template.replace(/\{\{(\w+)\}\}/g, (match, name: string) => {
    const value = params[name];
    return value === undefined ? match : String(value);
  });
};

export const LOCAL_ISSUE_PROVIDER_ID = "local";
export const LOCAL_ISSUE_PROVIDER_LABEL = en.messages.providerLabel;
export const LOCAL_ISSUES_DIR_NAME = "issues";
export const LOCAL_DEFAULT_AUTHOR = "本地用户";

export const LOCAL_ISSUE_CAPABILITIES: IssueProviderCapabilities = {
  create: true,
  edit: true,
  comment: true,
  dependencies: true,
  sync: false,
  claim: "git-ref",
  delivery: "git",
};

export interface IssueLocalProviderOptions {
  readonly id?: string;
  readonly label?: string;
  readonly miraHomeDir?: string;
  readonly now?: () => Date;
  /** Static author name or a getter (plugin config can change at runtime). */
  readonly defaultAuthor?: string | (() => string);
  readonly t?: IssueLocalTranslate;
}

export interface LocalIssueLocation {
  /** Canonical project root (main repo root for linked worktrees). */
  readonly projectRoot: string;
  readonly isGit: boolean;
  readonly projectId: string;
  readonly issuesDir: string;
}

export interface IssueDocument {
  readonly id: number;
  readonly title: string;
  readonly status: IssueStatus;
  readonly labels: string[];
  readonly assignee?: string;
  readonly parent?: string;
  readonly blockedBy: string[];
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly completedAt?: string;
  readonly closeReason?: IssueCloseReason;
  readonly completionSeq?: number;
  readonly body: string;
  readonly comments: IssueComment[];
}

interface LocatedEntry {
  readonly filePath: string;
  readonly fileName: string;
  readonly number: number;
  readonly key: string;
  readonly conflict?: string;
  readonly document: IssueDocument;
}

const ISSUE_FILE_PATTERN = /^(\d+)(?:[-.].*)?\.md$/;

function expandHomePath(input: string): string {
  if (input === "~") {
    return os.homedir();
  }
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(os.homedir(), input.slice(2));
  }
  return input;
}

function safeRealpath(target: string): string {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return path.resolve(target);
  }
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

function isFileWithinDir(baseDir: string, targetPath: string): boolean {
  try {
    assertPathWithinBase(baseDir, targetPath, "Issue path escapes issues directory");
    return true;
  } catch {
    return false;
  }
}

interface GitRootInfo {
  readonly isGit: boolean;
  readonly projectRoot: string;
}

function resolveGitRoot(start: string): GitRootInfo {
  let cursor = start;
  while (true) {
    const dotGit = path.join(cursor, ".git");
    try {
      const stat = fs.statSync(dotGit);
      if (stat.isDirectory()) {
        return { isGit: true, projectRoot: safeRealpath(cursor) };
      }
      if (stat.isFile()) {
        const raw = fs.readFileSync(dotGit, "utf8");
        const match = /^gitdir:\s*(.+)$/m.exec(raw);
        if (match?.[1]) {
          const gitDir = path.resolve(cursor, match[1].trim());
          const commonDirFile = path.join(gitDir, "commondir");
          let commonGitDir = gitDir;
          if (fs.existsSync(commonDirFile)) {
            const relCommon = fs.readFileSync(commonDirFile, "utf8").trim();
            if (relCommon) {
              commonGitDir = path.resolve(gitDir, relCommon);
            }
          } else if (path.basename(path.dirname(gitDir)) === "worktrees") {
            commonGitDir = path.dirname(path.dirname(gitDir));
          }
          if (path.basename(commonGitDir) === ".git") {
            return {
              isGit: true,
              projectRoot: safeRealpath(path.dirname(commonGitDir)),
            };
          }
        }
        return { isGit: true, projectRoot: safeRealpath(cursor) };
      }
    } catch {
      // Not a repository root at this level.
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return { isGit: false, projectRoot: safeRealpath(start) };
}

/** Mirrors Core's project storage id so out-of-repo issues land beside project config. */
export function computeLocalProjectId(projectRoot: string): string {
  const rawBase = path.basename(projectRoot) || "project";
  const slug =
    rawBase
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "project";
  const digest = crypto.createHash("sha256").update(projectRoot).digest("hex").slice(0, 10);
  return `${slug}-${digest}`;
}

export function resolveMiraHomeDir(override?: string): string {
  if (override && override.trim()) {
    return path.resolve(expandHomePath(override.trim()));
  }
  const fromEnv = process.env.MIRA_HOME?.trim();
  if (fromEnv) {
    return path.resolve(expandHomePath(fromEnv));
  }
  return path.join(os.homedir(), ".mira");
}

export function resolveLocalIssueLocation(
  cwd: string,
  options: {
    readonly miraHomeDir?: string;
    readonly projectId?: string;
    readonly homeBaseDir?: string;
  } = {},
): LocalIssueLocation {
  const resolvedCwd = path.resolve(expandHomePath(cwd));
  const git = resolveGitRoot(resolvedCwd);
  const projectRoot = git.projectRoot;
  const rawProjectId = options.projectId?.trim();
  if (
    rawProjectId !== undefined &&
    rawProjectId.length > 0 &&
    (rawProjectId === "." ||
      rawProjectId === ".." ||
      rawProjectId.includes("/") ||
      rawProjectId.includes("\\") ||
      rawProjectId.includes("\0") ||
      /^\.+$/.test(rawProjectId))
  ) {
    throw new Error(`Invalid projectId: ${options.projectId}`);
  }
  const projectId = rawProjectId || computeLocalProjectId(projectRoot);
  let issuesDir: string;
  if (git.isGit) {
    issuesDir = path.join(projectRoot, ".mira", LOCAL_ISSUES_DIR_NAME);
  } else {
    const projectsBase = path.resolve(
      resolveMiraHomeDir(options.miraHomeDir),
      "projects",
    );
    const projectDir = path.resolve(projectsBase, projectId);
    const targetDir = path.resolve(projectDir, LOCAL_ISSUES_DIR_NAME);
    const errorMessage = `Invalid projectId: ${options.projectId ?? projectId}`;
    assertPathWithinBase(projectsBase, projectDir, errorMessage);
    assertPathWithinBase(projectDir, targetDir, errorMessage);
    issuesDir = targetDir;
  }
  return { projectRoot, isGit: git.isGit, projectId, issuesDir };
}

function normalizeStatus(raw: unknown): IssueStatus {
  if (typeof raw === "string") {
    const value = raw.trim().toLowerCase();
    if ((ISSUE_STATUSES as readonly string[]).includes(value)) {
      return value as IssueStatus;
    }
    if (value === "open" || value === "todo" || value === "backlog") {
      return "ready";
    }
    if (value === "closed" || value === "completed") {
      return "done";
    }
    if (value === "progress" || value === "doing") {
      return "in_progress";
    }
  }
  return "ready";
}

function assertStatus(status: unknown, t: IssueLocalTranslate): IssueStatus {
  if (typeof status === "string" && (ISSUE_STATUSES as readonly string[]).includes(status)) {
    return status as IssueStatus;
  }
  throw new Error(
    t("error.invalidStatus", {
      status: String(status),
      statuses: ISSUE_STATUSES.join(t("common.listSeparator")),
    }),
  );
}

function normalizeIssueRefValue(providerId: string, raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  if (trimmed.includes(":")) {
    return trimmed;
  }
  if (/^\d+(?:-\d+)?$/.test(trimmed)) {
    return `${providerId}:${trimmed}`;
  }
  return trimmed;
}

function normalizeRefList(providerId: string, raw: unknown): string[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    if (typeof item !== "string" && typeof item !== "number") {
      continue;
    }
    const normalized = normalizeIssueRefValue(providerId, String(item));
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      out.push(normalized);
    }
  }
  return out;
}

function stripMatchingQuotes(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      if (first === '"') {
        try {
          return JSON.parse(trimmed) as string;
        } catch {
          return trimmed.slice(1, -1);
        }
      }
      return trimmed.slice(1, -1).replace(/''/g, "'");
    }
  }
  return trimmed;
}

function splitInlineYamlArray(raw: string): string[] {
  const parts: string[] = [];
  let current = "";
  let quote: string | null = null;
  let escaped = false;
  for (const ch of raw) {
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (quote) {
      current += ch;
      if (ch === "\\" && quote === '"') {
        escaped = true;
        continue;
      }
      if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === ",") {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0 || parts.length > 0) {
    parts.push(current);
  }
  return parts.map((part) => stripMatchingQuotes(part)).filter((part) => part.length > 0);
}

function parseYamlArrayValue(raw: string): string[] {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("[")) {
    return [];
  }
  const inner = trimmed.endsWith("]") ? trimmed.slice(1, -1).trim() : trimmed.slice(1).trim();
  if (!inner) {
    return [];
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (Array.isArray(parsed)) {
      return parsed.map((v) => String(v)).filter((v) => v.trim().length > 0);
    }
  } catch {
    // Fall back to a lenient comma split for hand-written YAML.
  }
  return splitInlineYamlArray(inner);
}

interface ParsedFrontmatter {
  readonly fields: Record<string, string>;
  readonly arrays: Record<string, string[]>;
  readonly body: string;
}

function parseFrontmatter(raw: string): ParsedFrontmatter {
  const text = raw.replace(/\r\n/g, "\n");
  if (!text.startsWith("---\n")) {
    return { fields: {}, arrays: {}, body: text };
  }
  const closing = text.indexOf("\n---", 4);
  if (closing === -1) {
    return { fields: {}, arrays: {}, body: text };
  }
  const header = text.slice(4, closing);
  let body = text.slice(closing + 4);
  if (body.startsWith("\n")) {
    body = body.slice(1);
  }
  const fields: Record<string, string> = {};
  const arrays: Record<string, string[]> = {};
  const lines = header.split("\n");
  let listKey: string | undefined;
  for (const line of lines) {
    const listMatch = /^\s*-\s+(.*)$/.exec(line);
    if (listMatch && listKey) {
      const value = stripMatchingQuotes(listMatch[1] ?? "");
      if (value) {
        (arrays[listKey] ??= []).push(value);
      }
      continue;
    }
    if (line.trim().length === 0 || line.trim().startsWith("#")) {
      listKey = undefined;
      continue;
    }
    const match = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!match) {
      listKey = undefined;
      continue;
    }
    const key = match[1] ?? "";
    const rawValue = (match[2] ?? "").trim();
    if (!rawValue) {
      listKey = key;
      arrays[key] ??= [];
      continue;
    }
    listKey = undefined;
    if (rawValue.startsWith("[")) {
      arrays[key] = parseYamlArrayValue(rawValue);
      continue;
    }
    fields[key] = stripMatchingQuotes(rawValue);
  }
  return { fields, arrays, body };
}

function splitIssueBodyAndComments(
  rawBody: string,
  t: IssueLocalTranslate,
): {
  readonly body: string;
  readonly comments: IssueComment[];
} {
  const lines = rawBody.replace(/\r\n/g, "\n").split("\n");
  let headingIndex = -1;
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim() === "## 评论") {
      headingIndex = i;
      break;
    }
  }
  if (headingIndex === -1) {
    return { body: rawBody.trim(), comments: [] };
  }
  const body = lines.slice(0, headingIndex).join("\n").trim();
  const commentText = lines.slice(headingIndex + 1).join("\n");
  const comments: IssueComment[] = [];
  const sections = commentText.split(/^### /m).slice(1);
  for (const section of sections) {
    const newline = section.indexOf("\n");
    const header = (newline === -1 ? section : section.slice(0, newline)).trim();
    const content = newline === -1 ? "" : section.slice(newline + 1).trim();
    const sep = header.lastIndexOf(" · ");
    let author = t("comment.unknownAuthor");
    let createdAt = "";
    if (sep !== -1) {
      author = header.slice(0, sep).trim() || author;
      createdAt = header.slice(sep + 3).trim();
    } else {
      author = header;
    }
    if (!content && !author) {
      continue;
    }
    comments.push({ author, createdAt, body: content });
  }
  return { body, comments };
}

export function parseIssueDocument(
  raw: string,
  fallbackNumber: number,
  t: IssueLocalTranslate = defaultIssueLocalT,
): IssueDocument {
  const parsed = parseFrontmatter(raw);
  const idRaw = Number.parseInt(parsed.fields.id ?? "", 10);
  const id = Number.isFinite(idRaw) && idRaw > 0 ? idRaw : fallbackNumber;
  const title =
    (parsed.fields.title ?? "").trim() ||
    t("issue.fallbackTitle", {
      id: Number.isFinite(idRaw) && idRaw > 0 ? idRaw : fallbackNumber,
    });
  const status = normalizeStatus(parsed.fields.status);
  const labels = normalizeIssueLabels(parsed.arrays.labels ?? []);
  const assignee = (parsed.fields.assignee ?? "").trim() || undefined;
  const parent = (parsed.fields.parent ?? "").trim() || undefined;
  const blockedBy = (parsed.arrays.blockedBy ?? []).map((v) => v.trim()).filter(Boolean);
  const { body, comments } = splitIssueBodyAndComments(parsed.body, t);
  const nowIso = new Date(0).toISOString();
  const createdAt = (parsed.fields.createdAt ?? "").trim() || nowIso;
  const updatedAt = (parsed.fields.updatedAt ?? "").trim() || createdAt;
  const completedAt = (parsed.fields.completedAt ?? "").trim() || undefined;
  const rawCloseReason = (parsed.fields.closeReason ?? "").trim();
  const closeReason: IssueCloseReason | undefined =
    rawCloseReason === "completed" || rawCloseReason === "not_planned"
      ? rawCloseReason
      : undefined;
  const seqRaw = Number.parseInt(parsed.fields.completionSeq ?? "", 10);
  const completionSeq = Number.isFinite(seqRaw) && seqRaw > 0 ? seqRaw : undefined;
  return {
    id,
    title,
    status,
    labels,
    ...(assignee ? { assignee } : {}),
    ...(parent ? { parent } : {}),
    blockedBy,
    createdAt,
    updatedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(closeReason ? { closeReason } : {}),
    ...(completionSeq !== undefined ? { completionSeq } : {}),
    body,
    comments,
  };
}

function yamlQuote(value: string): string {
  return JSON.stringify(value);
}

function yamlArray(values: readonly string[]): string {
  return `[${values.map((v) => yamlQuote(v)).join(", ")}]`;
}

export function serializeIssueDocument(doc: IssueDocument): string {
  const lines = [
    "---",
    `id: ${doc.id}`,
    `title: ${yamlQuote(doc.title)}`,
    `status: ${doc.status}`,
    `labels: ${yamlArray(doc.labels)}`,
    `assignee: ${doc.assignee ? yamlQuote(doc.assignee) : '""'}`,
    `parent: ${doc.parent ? yamlQuote(doc.parent) : '""'}`,
    `blockedBy: ${yamlArray(doc.blockedBy)}`,
    `createdAt: ${yamlQuote(doc.createdAt)}`,
    `updatedAt: ${yamlQuote(doc.updatedAt)}`,
    ...(doc.completedAt ? [`completedAt: ${yamlQuote(doc.completedAt)}`] : []),
    ...(doc.closeReason ? [`closeReason: ${doc.closeReason}`] : []),
    ...(doc.completionSeq !== undefined ? [`completionSeq: ${doc.completionSeq}`] : []),
    "---",
  ];
  const parts: string[] = [lines.join("\n")];
  if (doc.body.trim()) {
    parts.push(`\n${doc.body.trim()}\n`);
  }
  if (doc.comments.length > 0) {
    parts.push("\n## 评论\n");
    for (const comment of doc.comments) {
      parts.push(`\n### ${comment.author} · ${comment.createdAt}\n\n${comment.body.trim()}\n`);
    }
  }
  return `${parts.join("").replace(/\n+$/, "")}\n`;
}

function slugifyTitle(title: string): string {
  const slug = title
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40)
    .replace(/-+$/g, "");
  return slug || "issue";
}

function keyFromFileNumber(number: number, duplicateIndex: number): string {
  if (duplicateIndex === 0) {
    return String(number);
  }
  return `${number}-${duplicateIndex + 1}`;
}

function scanIssueFiles(issuesDir: string): readonly { fileName: string; number: number }[] {
  let names: string[];
  try {
    names = fs.readdirSync(issuesDir);
  } catch {
    return [];
  }
  const scanned: { fileName: string; number: number }[] = [];
  for (const fileName of names.sort((a, b) => a.localeCompare(b))) {
    const match = ISSUE_FILE_PATTERN.exec(fileName);
    if (!match?.[1]) {
      continue;
    }
    const number = Number.parseInt(match[1], 10);
    if (Number.isFinite(number) && number > 0) {
      scanned.push({ fileName, number });
    }
  }
  return scanned;
}

function loadEntries(
  issuesDir: string,
  providerId: string,
  t: IssueLocalTranslate,
): readonly LocatedEntry[] {
  const files = scanIssueFiles(issuesDir);
  const byNumber = new Map<number, typeof files>();
  for (const file of files) {
    const group = byNumber.get(file.number);
    if (group) {
      (group as { fileName: string; number: number }[]).push(file);
    } else {
      byNumber.set(file.number, [file]);
    }
  }
  const entries: LocatedEntry[] = [];
  for (const [number, group] of byNumber) {
    const conflict =
      group.length > 1
        ? t("error.duplicateNumber", { number, count: group.length })
        : undefined;
    group.forEach((file, index) => {
      const filePath = path.join(issuesDir, file.fileName);
      if (!isFileWithinDir(issuesDir, filePath)) {
        return;
      }
      let raw = "";
      try {
        raw = fs.readFileSync(filePath, "utf8");
      } catch {
        raw = "";
      }
      const parsedDoc = parseIssueDocument(raw, number, t);
      const doc: IssueDocument = {
        ...parsedDoc,
        id: number,
        parent: parsedDoc.parent
          ? normalizeIssueRefValue(providerId, parsedDoc.parent)
          : undefined,
        blockedBy: normalizeRefList(providerId, parsedDoc.blockedBy),
      };
      entries.push({
        filePath,
        fileName: file.fileName,
        number,
        key: keyFromFileNumber(number, index),
        ...(conflict ? { conflict } : {}),
        document: doc,
      });
    });
  }
  return entries;
}

function loadEntryByKey(
  issuesDir: string,
  providerId: string,
  key: string,
  t: IssueLocalTranslate,
): LocatedEntry | undefined {
  const trimmed = key.trim();
  const duplicateMatch = /^(\d+)-(\d+)$/.exec(trimmed);
  const plainMatch = /^\d+$/.exec(trimmed);
  if (!duplicateMatch && !plainMatch) {
    return resolveEntry(loadEntries(issuesDir, providerId, t), trimmed);
  }
  const targetNumber = Number.parseInt(
    duplicateMatch ? duplicateMatch[1]! : trimmed,
    10,
  );
  const targetIndex = duplicateMatch
    ? Number.parseInt(duplicateMatch[2]!, 10) - 1
    : 0;
  if (!Number.isFinite(targetNumber) || targetNumber <= 0 || targetIndex < 0) {
    return undefined;
  }
  const group = scanIssueFiles(issuesDir).filter(
    (file) => file.number === targetNumber,
  );
  const file = group[targetIndex];
  if (!file) {
    return undefined;
  }
  const conflict =
    group.length > 1
      ? t("error.duplicateNumber", { number: targetNumber, count: group.length })
      : undefined;
  const filePath = path.join(issuesDir, file.fileName);
  if (!isFileWithinDir(issuesDir, filePath)) {
    return undefined;
  }
  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    raw = "";
  }
  const parsedDoc = parseIssueDocument(raw, targetNumber, t);
  const doc: IssueDocument = {
    ...parsedDoc,
    id: targetNumber,
    parent: parsedDoc.parent
      ? normalizeIssueRefValue(providerId, parsedDoc.parent)
      : undefined,
    blockedBy: normalizeRefList(providerId, parsedDoc.blockedBy),
  };
  return {
    filePath,
    fileName: file.fileName,
    number: targetNumber,
    key: keyFromFileNumber(targetNumber, targetIndex),
    ...(conflict ? { conflict } : {}),
    document: doc,
  };
}

function resolveEntry(
  entries: readonly LocatedEntry[],
  key: string,
): LocatedEntry | undefined {
  const trimmed = key.trim();
  const duplicateMatch = /^(\d+)-(\d+)$/.exec(trimmed);
  if (duplicateMatch?.[1] && duplicateMatch[2]) {
    const number = Number.parseInt(duplicateMatch[1], 10);
    const index = Number.parseInt(duplicateMatch[2], 10) - 1;
    const matches = entries.filter((entry) => entry.number === number);
    return matches[index];
  }
  if (/^\d+$/.test(trimmed)) {
    const number = Number.parseInt(trimmed, 10);
    return entries.find((entry) => entry.number === number && entry.key === trimmed);
  }
  return entries.find((entry) => entry.key === trimmed);
}

function summaryFromEntry(
  entry: LocatedEntry,
  providerId: string,
): IssueSummary {
  const doc = entry.document;
  const isCompleted = doc.status === "done" && doc.closeReason !== "not_planned";
  const completedAt = isCompleted ? (doc.completedAt ?? doc.updatedAt) : undefined;
  const completionKey = isCompleted
    ? doc.completionSeq !== undefined
      ? `seq:${doc.completionSeq}`
      : `at:${doc.completedAt ?? doc.updatedAt}`
    : undefined;
  return {
    id: `${providerId}:${entry.key}`,
    ref: { providerId, key: entry.key },
    key: entry.key,
    providerId,
    title: doc.title,
    status: doc.status,
    labels: [...doc.labels],
    ...(doc.assignee ? { assignee: doc.assignee } : {}),
    ...(doc.parent ? { parent: doc.parent } : {}),
    blockedBy: [...doc.blockedBy],
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(completedAt ? { completedAt } : {}),
    ...(doc.closeReason ? { closeReason: doc.closeReason } : {}),
    ...(completionKey ? { completionKey } : {}),
    commentCount: doc.comments.length,
    ...(entry.conflict ? { conflict: entry.conflict } : {}),
  };
}

function detailFromEntry(entry: LocatedEntry, providerId: string): IssueDetail {
  return {
    ...summaryFromEntry(entry, providerId),
    body: entry.document.body,
    comments: entry.document.comments.map((c) => ({ ...c })),
  };
}

function ensureDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true });
}

function writeDocument(filePath: string, doc: IssueDocument): void {
  const dir = path.dirname(filePath);
  assertPathWithinBase(dir, filePath, `Invalid issue file path: ${filePath}`);
  ensureDirectory(dir);
  fs.writeFileSync(filePath, serializeIssueDocument(doc), "utf8");
}

function writeDocumentExclusive(filePath: string, doc: IssueDocument): void {
  ensureDirectory(path.dirname(filePath));
  fs.writeFileSync(filePath, serializeIssueDocument(doc), {
    encoding: "utf8",
    flag: "wx",
  });
}

function normalizeBlockedBy(providerId: string, values: readonly string[] | undefined): string[] {
  return normalizeRefList(providerId, values ?? []);
}

export function createIssueLocalProvider(
  options: IssueLocalProviderOptions = {},
): IssueProvider {
  const t = options.t ?? defaultIssueLocalT;
  const providerId = options.id?.trim() || LOCAL_ISSUE_PROVIDER_ID;
  const staticLabel = options.label?.trim();
  const now = options.now ?? (() => new Date());
  const resolveAuthor = (): string => {
    const configured =
      typeof options.defaultAuthor === "function"
        ? options.defaultAuthor()
        : options.defaultAuthor;
    const trimmed = configured?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : LOCAL_DEFAULT_AUTHOR;
  };
  const locationFor = (scope: IssueScope): LocalIssueLocation =>
    resolveLocalIssueLocation(scope.cwd, {
      ...(options.miraHomeDir ? { miraHomeDir: options.miraHomeDir } : {}),
      ...(scope.projectId ? { projectId: scope.projectId } : {}),
    });
  const entriesFor = (scope: IssueScope): { location: LocalIssueLocation; entries: readonly LocatedEntry[] } => {
    const location = locationFor(scope);
    return { location, entries: loadEntries(location.issuesDir, providerId, t) };
  };
  const findEntry = (scope: IssueScope, key: string): LocatedEntry => {
    const location = locationFor(scope);
    const entry = loadEntryByKey(location.issuesDir, providerId, key, t);
    if (!entry) {
      throw new Error(t("error.notFound", { key }));
    }
    return entry;
  };
  const maxNumberFor = (scope: IssueScope): number => {
    const location = locationFor(scope);
    const files = scanIssueFiles(location.issuesDir);
    let max = 0;
    for (const file of files) {
      if (file.number > max) {
        max = file.number;
      }
    }
    return max;
  };

  const provider: IssueProvider = {
    id: providerId,
    get label() {
      return staticLabel || t("providerLabel");
    },
    capabilities: LOCAL_ISSUE_CAPABILITIES,
    settingsTarget: { pluginId: "issue-local" },
    async detect(project) {
      if (!project.cwd?.trim()) {
        return false;
      }
      try {
        return fs.statSync(path.resolve(expandHomePath(project.cwd))).isDirectory();
      } catch {
        return false;
      }
    },
    async list(scope, filter?: IssueFilter) {
      const { entries } = entriesFor(scope);
      const summaries = entries.map((entry) => summaryFromEntry(entry, providerId));
      const filtered = summaries.filter((summary) => matchesIssueFilter(summary, filter));
      filtered.sort((a, b) => {
        if (a.updatedAt !== b.updatedAt) {
          return a.updatedAt < b.updatedAt ? 1 : -1;
        }
        const an = Number.parseInt(a.ref.key, 10);
        const bn = Number.parseInt(b.ref.key, 10);
        if (Number.isFinite(an) && Number.isFinite(bn) && an !== bn) {
          return an - bn;
        }
        return a.ref.key.localeCompare(b.ref.key);
      });
      return filtered;
    },
    async get(scope, key) {
      return detailFromEntry(findEntry(scope, key), providerId);
    },
    async create(scope, input: IssueCreateInput) {
      const title = input.title?.trim();
      if (!title) {
        throw new Error(t("error.emptyTitle"));
      }
      const status = input.status ? assertStatus(input.status, t) : "ready";
      const location = locationFor(scope);
      ensureDirectory(location.issuesDir);
      let number = maxNumberFor(scope) + 1;
      const timestamp = now().toISOString();
      const slug = slugifyTitle(title);
      const maxAttempts = 64;
      let doc!: IssueDocument;
      let fileName!: string;
      let filePath!: string;
      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        doc = {
          id: number,
          title,
          status,
          labels: normalizeIssueLabels(input.labels),
          ...(input.assignee?.trim() ? { assignee: input.assignee.trim() } : {}),
          ...(input.parent?.trim()
            ? { parent: normalizeIssueRefValue(providerId, input.parent) }
            : {}),
          blockedBy: normalizeBlockedBy(providerId, input.blockedBy),
          createdAt: timestamp,
          updatedAt: timestamp,
          ...(status === "done"
            ? { completedAt: timestamp, closeReason: "completed" as const, completionSeq: 1 }
            : {}),
          body: (input.body ?? "").trim(),
          comments: [],
        };
        fileName = `${number}-${slug}.md`;
        filePath = path.join(location.issuesDir, fileName);
        try {
          writeDocumentExclusive(filePath, doc);
          break;
        } catch (err) {
          if (
            (err as NodeJS.ErrnoException)?.code === "EEXIST" &&
            attempt + 1 < maxAttempts
          ) {
            number = Math.max(number + 1, maxNumberFor(scope) + 1);
            continue;
          }
          throw err;
        }
      }
      const entry: LocatedEntry = {
        filePath,
        fileName,
        number,
        key: String(number),
        document: doc,
      };
      return detailFromEntry(entry, providerId);
    },
    async update(scope, key, patch: IssueWritePatch) {
      const entry = findEntry(scope, key);
      const current = entry.document;
      const nextTitle =
        patch.title !== undefined ? patch.title.trim() : current.title;
      if (!nextTitle) {
        throw new Error(t("error.emptyTitle"));
      }
      const nextStatus = patch.status !== undefined ? assertStatus(patch.status, t) : current.status;
      const nextLabels =
        patch.labels !== undefined
          ? normalizeIssueLabels(patch.labels)
          : [...current.labels];
      const nextBody = patch.body !== undefined ? patch.body.trim() : current.body;
      let nextAssignee = current.assignee;
      if (patch.assignee !== undefined) {
        const trimmed = patch.assignee === null ? "" : patch.assignee.trim();
        nextAssignee = trimmed || undefined;
      }
      let nextParent = current.parent;
      if (patch.parent !== undefined) {
        nextParent =
          patch.parent === null
            ? undefined
            : normalizeIssueRefValue(providerId, patch.parent);
      }
      const nextBlockedBy =
        patch.blockedBy !== undefined
          ? normalizeBlockedBy(providerId, patch.blockedBy)
          : [...current.blockedBy];
      const timestamp = now().toISOString();
      const wasDone = current.status === "done";
      const isNowDone = nextStatus === "done";
      let nextCompletedAt: string | undefined;
      let nextCloseReason: IssueCloseReason | undefined;
      let nextCompletionSeq = current.completionSeq;
      if (isNowDone && !wasDone) {
        nextCompletedAt = timestamp;
        nextCloseReason = "completed";
        nextCompletionSeq = (current.completionSeq ?? 0) + 1;
      } else if (isNowDone && wasDone) {
        nextCompletedAt = current.completedAt ?? current.updatedAt;
        nextCloseReason = current.closeReason ?? "completed";
      } else {
        // Reopened: clear completion metadata, keep completionSeq so re-closing yields a new key.
        nextCompletedAt = undefined;
        nextCloseReason = undefined;
      }
      const {
        completedAt: _prevCompletedAt,
        closeReason: _prevCloseReason,
        completionSeq: _prevCompletionSeq,
        ...baseCurrent
      } = current;
      const next: IssueDocument = {
        ...baseCurrent,
        id: entry.number,
        title: nextTitle,
        status: nextStatus,
        labels: nextLabels,
        ...(nextAssignee ? { assignee: nextAssignee } : {}),
        ...(nextParent ? { parent: nextParent } : {}),
        blockedBy: nextBlockedBy,
        updatedAt: timestamp,
        ...(nextCompletedAt ? { completedAt: nextCompletedAt } : {}),
        ...(nextCloseReason ? { closeReason: nextCloseReason } : {}),
        ...(nextCompletionSeq !== undefined ? { completionSeq: nextCompletionSeq } : {}),
        body: nextBody,
        comments: current.comments.map((c) => ({ ...c })),
      };
      writeDocument(entry.filePath, next);
      const updatedEntry: LocatedEntry = {
        ...entry,
        document: next,
      };
      return detailFromEntry(updatedEntry, providerId);
    },
    async comment(scope, key, body, commentOptions?: IssueCommentOptions) {
      const entry = findEntry(scope, key);
      const text = body.trim();
      if (!text) {
        throw new Error(t("error.emptyComment"));
      }
      const author = commentOptions?.author?.trim() || resolveAuthor();
      const timestamp = now().toISOString();
      const next: IssueDocument = {
        ...entry.document,
        id: entry.number,
        updatedAt: timestamp,
        comments: [
          ...entry.document.comments,
          { author, createdAt: timestamp, body: text },
        ],
      };
      writeDocument(entry.filePath, next);
    },
  };

  return provider;
}
