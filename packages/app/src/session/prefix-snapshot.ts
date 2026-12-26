import { createHash } from "node:crypto";
import type {
  PromptCacheInvalidationReason,
  PromptCacheInvalidationRecord,
  PromptCacheOutboundFingerprint,
  RuntimeContextFile,
  RuntimeMcpServerSpec,
  RuntimeSessionTool,
  RuntimeSkillSpec,
} from "@mira/runtime-api";

export const PREFIX_SNAPSHOT_BLOB_KV_PREFIX = "prefix_snapshot_blob:";
export const CACHE_INVALIDATION_KV_PREFIX = "cache_inv:";
export const CACHE_FINGERPRINT_KV_PREFIX = "cache_fp:";
export const MAX_CACHE_INVALIDATION_RECORDS = 200;

export const DEFAULT_MAX_INLINE_FILE_CHARS = 4_000;
export const DEFAULT_MAX_TOTAL_NOTICE_CHARS = 8_000;

export interface PrefixSnapshotTool {
  readonly name: string;
  readonly label?: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly readOnlyHint?: boolean;
}

/**
 * Immutable content-addressed snapshot of the session's prompt prefix inputs
 * (contextFiles, skills, tool declarations/order, and MCP server order).
 * Stored in `store.kv` under `prefix_snapshot_blob:<sha256>` so session summaries
 * stay compact and identical snapshots are deduplicated across sessions.
 */
export interface SessionPrefixSnapshot {
  readonly version: 1;
  readonly contextFiles?: readonly RuntimeContextFile[];
  readonly skills?: readonly RuntimeSkillSpec[];
  readonly tools?: readonly PrefixSnapshotTool[];
  readonly mcpServerOrder?: readonly string[];
}

/**
 * Value-free digest map of what the model last received (either via the initial/refreshed
 * snapshot or via a successfully delivered `<mira_context_update>` block).
 * Persisted in the session summary so duplicate notices are suppressed across Core restarts.
 */
export interface SessionPrefixKnownState {
  readonly contextFiles?: Readonly<Record<string, string>>;
  readonly skills?: Readonly<Record<string, string>>;
  readonly toolDescriptions?: Readonly<Record<string, string>>;
}

export interface PrefixUpdateNoticeResult {
  readonly block: string;
  readonly nextKnownState: SessionPrefixKnownState;
}

export interface ReconcileToolsResult {
  readonly tools: readonly RuntimeSessionTool[] | undefined;
  readonly updatedSnapshotTools: readonly PrefixSnapshotTool[] | undefined;
  readonly structuralChanged: boolean;
}

export interface ReconcileMcpServersResult {
  readonly mcpServers: readonly RuntimeMcpServerSpec[] | undefined;
  readonly updatedOrder: readonly string[] | undefined;
  readonly structuralChanged: boolean;
}

const VALID_INVALIDATION_REASONS: ReadonlySet<string> = new Set<PromptCacheInvalidationReason>([
  "system_prompt",
  "tools",
  "history_rewrite",
  "privacy_policy",
  "expired",
  "upstream_miss",
  "unknown",
]);

const SAFE_HASH_RE = /^[0-9a-f]{8,64}$|^off$|^none$/i;
const SAFE_DETAIL_RE = /^[a-z0-9._:/-]{1,80}$/i;
const SAFE_ID_RE = /^[\w.:/@+-]{1,128}$/;

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalJson(item))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const parts: string[] = [];
  for (const key of keys) {
    const v = obj[key];
    if (v === undefined) continue;
    parts.push(`${JSON.stringify(key)}:${canonicalJson(v)}`);
  }
  return `{${parts.join(",")}}`;
}

export function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function shortDigest(text: string): string {
  return sha256Hex(text).slice(0, 16);
}

function normalizeSkillForSnapshot(skill: RuntimeSkillSpec): RuntimeSkillSpec {
  return {
    name: skill.name,
    description: skill.description,
    filePath: skill.filePath,
    baseDir: skill.baseDir,
    ...(skill.source !== undefined ? { source: skill.source } : {}),
    ...(skill.hide !== undefined ? { hide: skill.hide } : {}),
  };
}

function normalizeContextFileForSnapshot(file: RuntimeContextFile): RuntimeContextFile {
  return {
    path: file.path,
    content: file.content,
  };
}

export function toPrefixSnapshotTool(tool: RuntimeSessionTool): PrefixSnapshotTool {
  return {
    name: tool.name,
    ...(tool.label !== undefined ? { label: tool.label } : {}),
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.readOnlyHint !== undefined ? { readOnlyHint: tool.readOnlyHint } : {}),
  };
}

export function buildSessionPrefixSnapshot(input: {
  readonly contextFiles?: readonly RuntimeContextFile[];
  readonly skills?: readonly RuntimeSkillSpec[];
  readonly tools?: readonly RuntimeSessionTool[];
  readonly mcpServers?: readonly RuntimeMcpServerSpec[];
}): SessionPrefixSnapshot {
  return {
    version: 1,
    ...(input.contextFiles !== undefined
      ? { contextFiles: input.contextFiles.map(normalizeContextFileForSnapshot) }
      : {}),
    ...(input.skills !== undefined
      ? { skills: input.skills.map(normalizeSkillForSnapshot) }
      : {}),
    ...(input.tools !== undefined
      ? { tools: input.tools.map(toPrefixSnapshotTool) }
      : {}),
    ...(input.mcpServers !== undefined
      ? { mcpServerOrder: input.mcpServers.map((s) => s.name) }
      : {}),
  };
}

export function prefixSnapshotBlobKey(snapshot: SessionPrefixSnapshot): string {
  return `${PREFIX_SNAPSHOT_BLOB_KV_PREFIX}${sha256Hex(canonicalJson(snapshot))}`;
}

export function isValidSessionPrefixSnapshot(
  value: unknown,
): value is SessionPrefixSnapshot {
  if (!value || typeof value !== "object") return false;
  const rec = value as Record<string, unknown>;
  if (rec.version !== 1) return false;
  if (
    rec.contextFiles !== undefined &&
    (!Array.isArray(rec.contextFiles) ||
      !rec.contextFiles.every(
        (f) =>
          f &&
          typeof f === "object" &&
          typeof (f as Record<string, unknown>).path === "string" &&
          typeof (f as Record<string, unknown>).content === "string",
      ))
  ) {
    return false;
  }
  if (
    rec.skills !== undefined &&
    (!Array.isArray(rec.skills) ||
      !rec.skills.every(
        (s) =>
          s &&
          typeof s === "object" &&
          typeof (s as Record<string, unknown>).name === "string" &&
          typeof (s as Record<string, unknown>).description === "string" &&
          typeof (s as Record<string, unknown>).filePath === "string" &&
          typeof (s as Record<string, unknown>).baseDir === "string",
      ))
  ) {
    return false;
  }
  if (
    rec.tools !== undefined &&
    (!Array.isArray(rec.tools) ||
      !rec.tools.every(
        (t) =>
          t &&
          typeof t === "object" &&
          typeof (t as Record<string, unknown>).name === "string" &&
          typeof (t as Record<string, unknown>).description === "string" &&
          typeof (t as Record<string, unknown>).inputSchema === "object" &&
          (t as Record<string, unknown>).inputSchema !== null,
      ))
  ) {
    return false;
  }
  if (
    rec.mcpServerOrder !== undefined &&
    (!Array.isArray(rec.mcpServerOrder) ||
      !rec.mcpServerOrder.every((n) => typeof n === "string"))
  ) {
    return false;
  }
  return true;
}

function hashSkillSpec(skill: RuntimeSkillSpec): string {
  return shortDigest(
    canonicalJson({
      name: skill.name,
      description: skill.description,
      filePath: skill.filePath,
      baseDir: skill.baseDir,
      hide: Boolean(skill.hide),
    }),
  );
}

export function buildKnownStateFromSnapshot(
  snapshot: SessionPrefixSnapshot,
): SessionPrefixKnownState {
  const contextFiles: Record<string, string> = {};
  for (const file of snapshot.contextFiles ?? []) {
    contextFiles[file.path] = shortDigest(file.content);
  }
  const skills: Record<string, string> = {};
  for (const skill of snapshot.skills ?? []) {
    if (skill.hide) continue;
    skills[skill.name] = hashSkillSpec(skill);
  }
  const toolDescriptions: Record<string, string> = {};
  for (const tool of snapshot.tools ?? []) {
    toolDescriptions[tool.name] = shortDigest(tool.description);
  }
  return {
    ...(Object.keys(contextFiles).length > 0 ? { contextFiles } : {}),
    ...(Object.keys(skills).length > 0 ? { skills } : {}),
    ...(Object.keys(toolDescriptions).length > 0 ? { toolDescriptions } : {}),
  };
}

/**
 * Reconciles freshly resolved tools (already filtered by latest permissions and bound to
 * latest `execute` handlers) against the session's snapshotted tool order & descriptions:
 *
 * - Removed or permission-revoked tools are dropped immediately (never delayed by snapshot).
 * - Existing tools preserve their snapshotted relative order; newly added tools append at the end.
 * - `execute` and `toolClass` always come from `latestTools`.
 * - If a tool's `inputSchema` changed, the new schema & description take effect immediately
 *   (`structuralChanged = true`).
 * - If only `description` (or `label`) changed (e.g. `task` tool's `Available roles:` list),
 *   the snapshotted description is preserved to keep the tools cache breakpoint intact; the
 *   caller delivers the description delta via `buildPrefixUpdateNotice`.
 */
export function reconcileToolsWithSnapshot(
  snapshotTools: readonly PrefixSnapshotTool[] | undefined,
  latestTools: readonly RuntimeSessionTool[] | undefined,
): ReconcileToolsResult {
  if (latestTools === undefined) {
    return {
      tools: undefined,
      updatedSnapshotTools: undefined,
      structuralChanged: (snapshotTools?.length ?? 0) > 0,
    };
  }
  if (!snapshotTools) {
    return {
      tools: latestTools,
      updatedSnapshotTools: latestTools.map(toPrefixSnapshotTool),
      structuralChanged: false,
    };
  }

  const latestByName = new Map<string, RuntimeSessionTool>();
  for (const tool of latestTools) {
    latestByName.set(tool.name, tool);
  }

  const reconciled: RuntimeSessionTool[] = [];
  const nextSnapshot: PrefixSnapshotTool[] = [];
  const seen = new Set<string>();
  let structuralChanged = false;

  for (const snap of snapshotTools) {
    const latest = latestByName.get(snap.name);
    if (!latest) {
      // Tool removed or revoked by tightened permissions -> drop immediately.
      structuralChanged = true;
      continue;
    }
    seen.add(snap.name);
    const sameSchema =
      canonicalJson(snap.inputSchema) === canonicalJson(latest.inputSchema);
    if (!sameSchema) {
      // Real parameter schema change -> apply immediately.
      structuralChanged = true;
      reconciled.push(latest);
      nextSnapshot.push(toPrefixSnapshotTool(latest));
    } else {
      // Preserve snapshotted description/label to keep the tools cache prefix byte-identical,
      // while always using the latest execute handler & toolClass.
      const effectiveTool: RuntimeSessionTool =
        latest.description === snap.description &&
        latest.label === snap.label &&
        latest.readOnlyHint === snap.readOnlyHint
          ? latest
          : {
              ...latest,
              description: snap.description,
              ...(snap.label !== undefined ? { label: snap.label } : {}),
              ...(snap.readOnlyHint !== undefined
                ? { readOnlyHint: snap.readOnlyHint }
                : {}),
            };
      reconciled.push(effectiveTool);
      nextSnapshot.push(snap);
    }
  }

  // Append newly added tools at the end to preserve prefix order of existing tools.
  for (const latest of latestTools) {
    if (seen.has(latest.name)) continue;
    structuralChanged = true;
    reconciled.push(latest);
    nextSnapshot.push(toPrefixSnapshotTool(latest));
  }

  return {
    tools: reconciled,
    updatedSnapshotTools: nextSnapshot,
    structuralChanged,
  };
}

/**
 * Reconciles freshly resolved MCP server specs against the session's snapshotted server order:
 * removed servers drop immediately, existing servers preserve relative order with latest configs
 * (including updated `disabledTools`), and newly added servers append at the end.
 */
export function reconcileMcpServersWithSnapshot(
  snapshotOrder: readonly string[] | undefined,
  latestServers: readonly RuntimeMcpServerSpec[] | undefined,
): ReconcileMcpServersResult {
  if (latestServers === undefined) {
    return {
      mcpServers: undefined,
      updatedOrder: undefined,
      structuralChanged: (snapshotOrder?.length ?? 0) > 0,
    };
  }
  if (!snapshotOrder) {
    return {
      mcpServers: latestServers,
      updatedOrder: latestServers.map((s) => s.name),
      structuralChanged: false,
    };
  }

  const latestByName = new Map<string, RuntimeMcpServerSpec>();
  for (const spec of latestServers) {
    latestByName.set(spec.name, spec);
  }

  const ordered: RuntimeMcpServerSpec[] = [];
  const seen = new Set<string>();
  let structuralChanged = false;

  for (const name of snapshotOrder) {
    const spec = latestByName.get(name);
    if (!spec) {
      structuralChanged = true;
      continue;
    }
    seen.add(name);
    ordered.push(spec);
  }

  for (const spec of latestServers) {
    if (seen.has(spec.name)) continue;
    structuralChanged = true;
    ordered.push(spec);
  }

  return {
    mcpServers: ordered,
    updatedOrder: ordered.map((s) => s.name),
    structuralChanged,
  };
}

function extractRolesBlock(description: string): string | undefined {
  const marker = "\n\nAvailable roles:\n";
  const idx = description.indexOf(marker);
  return idx >= 0 ? description.slice(idx + 2) : undefined;
}

/**
 * Computes an append-only English `<mira_context_update>` block for the current user turn
 * whenever `latestContextFiles`, `latestSkills`, or description-only tool definitions differ
 * from what the model last saw (`knownState ?? buildKnownStateFromSnapshot(snapshot)`).
 *
 * Returns `undefined` when nothing changed. Callers must only persist `nextKnownState`
 * after the turn is accepted by the model so a failed send retries the notice.
 */
export function buildPrefixUpdateNotice(params: {
  readonly snapshot: SessionPrefixSnapshot;
  readonly knownState?: SessionPrefixKnownState;
  readonly latestContextFiles?: readonly RuntimeContextFile[];
  readonly latestSkills?: readonly RuntimeSkillSpec[];
  readonly latestTools?: readonly RuntimeSessionTool[];
  readonly maxInlineFileChars?: number;
  readonly maxTotalChars?: number;
}): PrefixUpdateNoticeResult | undefined {
  const maxInline = params.maxInlineFileChars ?? DEFAULT_MAX_INLINE_FILE_CHARS;
  const maxTotal = params.maxTotalChars ?? DEFAULT_MAX_TOTAL_NOTICE_CHARS;

  const baseKnown =
    params.knownState ?? buildKnownStateFromSnapshot(params.snapshot);
  const prevFiles = baseKnown.contextFiles ?? {};
  const prevSkills = baseKnown.skills ?? {};
  const prevToolDescs = baseKnown.toolDescriptions ?? {};

  const nextFiles: Record<string, string> = {};
  const nextSkills: Record<string, string> = {};
  const nextToolDescs: Record<string, string> = {};

  const sections: string[] = [];
  let usedChars = 0;

  const pushSection = (text: string, fallbackShort: string): void => {
    const candidate =
      usedChars + text.length <= maxTotal ? text : fallbackShort;
    sections.push(candidate);
    usedChars += candidate.length + 2;
  };

  // 1. Context files (added / modified / removed)
  if (params.latestContextFiles !== undefined) {
    const latestFileMap = new Map<string, RuntimeContextFile>();
    for (const file of params.latestContextFiles) {
      latestFileMap.set(file.path, file);
      nextFiles[file.path] = shortDigest(file.content);
    }

    for (const file of params.latestContextFiles) {
      const nextHash = nextFiles[file.path]!;
      const prevHash = prevFiles[file.path];
      if (prevHash === nextHash) continue;
      const verb = prevHash === undefined ? "added" : "updated";
      const fallback = `[Context file ${verb}: ${file.path}]\nContent omitted (${file.content.length} chars; exceeds inline limit). Re-read ${file.path} before acting on its rules.`;
      if (file.content.length > maxInline) {
        pushSection(fallback, fallback);
      } else {
        pushSection(`[Context file ${verb}: ${file.path}]\n${file.content}`, fallback);
      }
    }

    for (const prevPath of Object.keys(prevFiles)) {
      if (!latestFileMap.has(prevPath)) {
        const line = `[Context file removed: ${prevPath}]\nThis context file was removed and no longer applies.`;
        pushSection(line, line);
      }
    }
  } else if (Object.keys(prevFiles).length > 0) {
    Object.assign(nextFiles, prevFiles);
  }

  // 2. Skills (added / modified / removed)
  if (params.latestSkills !== undefined) {
    const latestVisibleSkills = params.latestSkills.filter((s) => !s.hide);
    const latestSkillMap = new Map<string, RuntimeSkillSpec>();
    for (const skill of latestVisibleSkills) {
      latestSkillMap.set(skill.name, skill);
      nextSkills[skill.name] = hashSkillSpec(skill);
    }

    for (const skill of latestVisibleSkills) {
      const nextHash = nextSkills[skill.name]!;
      const prevHash = prevSkills[skill.name];
      if (prevHash === nextHash) continue;
      const verb = prevHash === undefined ? "added" : "updated";
      const fallback = `[Skill ${verb}: ${skill.name}]\nPath: ${skill.filePath} (re-read this skill file for full instructions).`;
      const desc =
        skill.description.length > maxInline
          ? `${skill.description.slice(0, 300)}... (re-read ${skill.filePath})`
          : skill.description;
      pushSection(
        `[Skill ${verb}: ${skill.name}]\nDescription: ${desc}\nPath: ${skill.filePath}`,
        fallback,
      );
    }

    for (const prevName of Object.keys(prevSkills)) {
      if (!latestSkillMap.has(prevName)) {
        const line = `[Skill removed: ${prevName}]\nThis skill is no longer available.`;
        pushSection(line, line);
      }
    }
  } else if (Object.keys(prevSkills).length > 0) {
    Object.assign(nextSkills, prevSkills);
  }

  // 3. Description-only tool updates (e.g. `task` tool's Available roles list)
  if (params.latestTools !== undefined) {
    const snapToolMap = new Map(
      (params.snapshot.tools ?? []).map((t) => [t.name, t] as const),
    );
    for (const tool of params.latestTools) {
      const nextHash = shortDigest(tool.description);
      nextToolDescs[tool.name] = nextHash;
      const snap = snapToolMap.get(tool.name);
      // Only notify description-only changes for tools that kept their snapshotted schema;
      // newly added or schema-changed tools already sent their fresh definition to the runtime.
      if (!snap) continue;
      if (canonicalJson(snap.inputSchema) !== canonicalJson(tool.inputSchema)) {
        continue;
      }
      const prevHash = prevToolDescs[tool.name] ?? shortDigest(snap.description);
      if (prevHash === nextHash) continue;
      const rolesOnly =
        tool.name === "task" ? extractRolesBlock(tool.description) : undefined;
      const body = rolesOnly ?? tool.description;
      const fallback = `[Tool description updated: ${tool.name}]\nDescription changed (${body.length} chars; exceeds inline limit). Follow the latest workspace role/tool configuration.`;
      if (body.length > maxInline) {
        pushSection(fallback, fallback);
      } else {
        pushSection(`[Tool description updated: ${tool.name}]\n${body}`, fallback);
      }
    }
  } else if (Object.keys(prevToolDescs).length > 0) {
    Object.assign(nextToolDescs, prevToolDescs);
  }

  if (sections.length === 0) {
    return undefined;
  }

  const header =
    "<mira_context_update>\nWorkspace context files, skills, or tool descriptions changed since the session prefix was fixed. Treat the updates below as authoritative for this and subsequent turns (the earlier cached prefix was preserved intact):";
  const block = `${header}\n\n${sections.join("\n\n")}\n</mira_context_update>`;

  return {
    block,
    nextKnownState: {
      ...(Object.keys(nextFiles).length > 0 ? { contextFiles: nextFiles } : {}),
      ...(Object.keys(nextSkills).length > 0 ? { skills: nextSkills } : {}),
      ...(Object.keys(nextToolDescs).length > 0
        ? { toolDescriptions: nextToolDescs }
        : {}),
    },
  };
}

function sanitizeSafeHash(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_HASH_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeSafeId(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return SAFE_ID_RE.test(trimmed) ? trimmed : undefined;
}

function sanitizeNonNegInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

/**
 * Strictly whitelists fields of a cache invalidation record before persistence or RPC return,
 * guaranteeing that no prompt text, file content, or secret can ever be written to disk.
 */
export function sanitizeCacheInvalidationRecord(
  record: PromptCacheInvalidationRecord,
): PromptCacheInvalidationRecord {
  const reason: PromptCacheInvalidationReason = VALID_INVALIDATION_REASONS.has(
    record.reason,
  )
    ? record.reason
    : "unknown";
  const provider = sanitizeSafeId(record.provider);
  const model = sanitizeSafeId(record.model);
  const systemHash = sanitizeSafeHash(record.systemHash);
  const systemLength = sanitizeNonNegInt(record.systemLength);
  const previousSystemHash = sanitizeSafeHash(record.previousSystemHash);
  const previousSystemLength = sanitizeNonNegInt(record.previousSystemLength);
  const toolsHash = sanitizeSafeHash(record.toolsHash);
  const toolsLength = sanitizeNonNegInt(record.toolsLength);
  const previousToolsHash = sanitizeSafeHash(record.previousToolsHash);
  const previousToolsLength = sanitizeNonNegInt(record.previousToolsLength);
  const messagesPrefixHash = sanitizeSafeHash(record.messagesPrefixHash);
  const messagesPrefixLength = sanitizeNonNegInt(record.messagesPrefixLength);
  const previousMessagesPrefixHash = sanitizeSafeHash(
    record.previousMessagesPrefixHash,
  );
  const previousMessagesPrefixLength = sanitizeNonNegInt(
    record.previousMessagesPrefixLength,
  );
  const messageCount = sanitizeNonNegInt(record.messageCount);
  const previousMessageCount = sanitizeNonNegInt(record.previousMessageCount);
  const privacyPolicyHash = sanitizeSafeHash(record.privacyPolicyHash);
  const previousPrivacyPolicyHash = sanitizeSafeHash(
    record.previousPrivacyPolicyHash,
  );
  const elapsedMs = sanitizeNonNegInt(record.elapsedMs);
  const previousCacheTokens = sanitizeNonNegInt(record.previousCacheTokens);
  const detail =
    typeof record.detail === "string" && SAFE_DETAIL_RE.test(record.detail.trim())
      ? record.detail.trim()
      : undefined;

  return {
    timestamp: sanitizeNonNegInt(record.timestamp) ?? Date.now(),
    reason,
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(systemHash ? { systemHash } : {}),
    ...(systemLength !== undefined ? { systemLength } : {}),
    ...(previousSystemHash ? { previousSystemHash } : {}),
    ...(previousSystemLength !== undefined ? { previousSystemLength } : {}),
    ...(toolsHash ? { toolsHash } : {}),
    ...(toolsLength !== undefined ? { toolsLength } : {}),
    ...(previousToolsHash ? { previousToolsHash } : {}),
    ...(previousToolsLength !== undefined ? { previousToolsLength } : {}),
    ...(messagesPrefixHash ? { messagesPrefixHash } : {}),
    ...(messagesPrefixLength !== undefined ? { messagesPrefixLength } : {}),
    ...(previousMessagesPrefixHash ? { previousMessagesPrefixHash } : {}),
    ...(previousMessagesPrefixLength !== undefined
      ? { previousMessagesPrefixLength }
      : {}),
    ...(messageCount !== undefined ? { messageCount } : {}),
    ...(previousMessageCount !== undefined ? { previousMessageCount } : {}),
    ...(privacyPolicyHash ? { privacyPolicyHash } : {}),
    ...(previousPrivacyPolicyHash ? { previousPrivacyPolicyHash } : {}),
    ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    inputTokens: sanitizeNonNegInt(record.inputTokens) ?? 0,
    cacheReadTokens: sanitizeNonNegInt(record.cacheReadTokens) ?? 0,
    cacheWriteTokens: sanitizeNonNegInt(record.cacheWriteTokens) ?? 0,
    ...(previousCacheTokens !== undefined ? { previousCacheTokens } : {}),
    ...(detail ? { detail } : {}),
  };
}

export function sanitizeCacheFingerprint(
  fp: PromptCacheOutboundFingerprint,
): PromptCacheOutboundFingerprint | undefined {
  const systemHash = sanitizeSafeHash(fp.systemHash);
  const toolsHash = sanitizeSafeHash(fp.toolsHash);
  const messagesPrefixHash = sanitizeSafeHash(fp.messagesPrefixHash);
  const privacyPolicyHash = sanitizeSafeHash(fp.privacyPolicyHash);
  if (!systemHash || !toolsHash || !messagesPrefixHash || !privacyPolicyHash) {
    return undefined;
  }
  const messageCount = sanitizeNonNegInt(fp.messageCount);
  const messagesPrefixLength = sanitizeNonNegInt(fp.messagesPrefixLength);
  if (messageCount === undefined || messagesPrefixLength === undefined) {
    return undefined;
  }
  const provider = sanitizeSafeId(fp.provider);
  const model = sanitizeSafeId(fp.model);
  return {
    timestamp: sanitizeNonNegInt(fp.timestamp) ?? Date.now(),
    lastCacheTouchAt: sanitizeNonNegInt(fp.lastCacheTouchAt) ?? Date.now(),
    ...(provider ? { provider } : {}),
    ...(model ? { model } : {}),
    ...(fp.retention === "short" || fp.retention === "long"
      ? { retention: fp.retention }
      : {}),
    systemHash,
    systemLength: sanitizeNonNegInt(fp.systemLength) ?? 0,
    toolsHash,
    toolsLength: sanitizeNonNegInt(fp.toolsLength) ?? 0,
    messageCount,
    messagesPrefixHash,
    messagesPrefixLength,
    privacyPolicyHash,
    inputTokens: sanitizeNonNegInt(fp.inputTokens) ?? 0,
    cacheReadTokens: sanitizeNonNegInt(fp.cacheReadTokens) ?? 0,
    cacheWriteTokens: sanitizeNonNegInt(fp.cacheWriteTokens) ?? 0,
  };
}
