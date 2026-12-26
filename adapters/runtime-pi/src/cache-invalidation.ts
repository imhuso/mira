import { createHash, createHmac, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AssistantMessage, Context, Message, Tool } from "@earendil-works/pi-ai";
import type {
  ExpectedPrefixResetReason,
  PromptCacheInvalidationReason,
  PromptCacheInvalidationRecord,
  PromptCacheOutboundFingerprint,
  PromptCacheRetention,
} from "@mira/runtime-api";

const SHORT_CACHE_TTL_MS = 5 * 60_000;
const LONG_CACHE_TTL_MS = 60 * 60_000;
const SALT_FILE_NAME = "cache-hash.salt";

export interface OutboundRequestSummary {
  readonly systemHash: string;
  readonly systemLength: number;
  readonly toolsHash: string;
  readonly toolsLength: number;
  readonly messageCount: number;
  /** Salted rolling-chain hash covering all non-system messages [0..messageCount-1]. */
  readonly messagesPrefixHash: string;
  readonly messagesPrefixLength: number;
  /**
   * Salted rolling-chain hash covering messages [0..min(messageCount, prevCount)-1],
   * computed in the same pass when a previous `messageCount` is supplied.
   */
  readonly prefixHashAtPrevCount?: string;
  readonly prefixLengthAtPrevCount?: number;
}

export interface OutboundCacheObservation {
  readonly sessionId: string;
  readonly provider: string;
  readonly model: string;
  readonly retention?: PromptCacheRetention;
  readonly privacyPolicyHash: string;
  readonly summary: OutboundRequestSummary;
  readonly usage: {
    readonly inputTokens: number;
    readonly cacheReadTokens: number;
    readonly cacheWriteTokens: number;
  };
  readonly timestamp: number;
}

export interface SessionCacheTrackerRegistration {
  readonly initialFingerprint?: PromptCacheOutboundFingerprint;
  readonly onFingerprint?: (fp: PromptCacheOutboundFingerprint) => void;
  readonly onInvalidation?: (rec: PromptCacheInvalidationRecord) => void;
}

function canonicalize(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? "null" : canonicalize(v))).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  const out: string[] = [];
  for (const k of keys) {
    const v = obj[k];
    if (v === undefined) continue;
    out.push(`${JSON.stringify(k)}:${canonicalize(v)}`);
  }
  return `{${out.join(",")}}`;
}

export function saltedDigest(salt: Uint8Array, text: string): string {
  return createHmac("sha256", salt).update(text, "utf8").digest("hex").slice(0, 16);
}

/**
 * Loads or creates a host-private 32-byte random salt (`0600`) inside `agentDir` so
 * persisted hashes remain comparable across restarts without being rainbow-table reversible.
 */
export function loadOrCreateCacheHashSalt(agentDir?: string): Uint8Array {
  if (!agentDir) {
    return randomBytes(32);
  }
  const filePath = path.join(agentDir, SALT_FILE_NAME);
  try {
    const existing = fs.readFileSync(filePath);
    if (existing.length >= 32) {
      return existing;
    }
  } catch {
    // Missing or unreadable -> generate a fresh salt.
  }
  const salt = randomBytes(32);
  try {
    fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, salt, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } catch {
    // Fallback to in-memory salt if directory is read-only.
  }
  return salt;
}

function serializeToolForFingerprint(tool: Tool): string {
  return canonicalize({
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  });
}

function serializeSystemMessageForFingerprint(msg: Extract<Message, { role: "system" }>): string {
  return canonicalize({
    role: "system",
    content: msg.content,
    ...(msg.sections ? { sections: msg.sections } : {}),
    ...(msg.toolsAdded
      ? { toolsAdded: msg.toolsAdded.map((t) => serializeToolForFingerprint(t)) }
      : {}),
    ...(msg.toolsRemoved
      ? { toolsRemoved: msg.toolsRemoved.map((t) => t.name) }
      : {}),
  });
}

function serializeNonSystemMessageForFingerprint(msg: Message): string {
  switch (msg.role) {
    case "user":
      return canonicalize({
        role: "user",
        content: msg.content,
      });
    case "assistant":
      return canonicalize({
        role: "assistant",
        content: msg.content,
      });
    case "toolResult":
      return canonicalize({
        role: "toolResult",
        toolCallId: msg.toolCallId,
        toolName: msg.toolName,
        isError: Boolean(msg.isError),
        content: msg.content,
      });
    case "system":
      return serializeSystemMessageForFingerprint(msg);
  }
}

/**
 * WeakMap memo for immutable non-system message objects so repeated turns over long
 * histories avoid re-serializing unchanged message objects while still catching any
 * newly constructed / masked / rewritten message object.
 */
const messageContentDigestCache = new WeakMap<
  object,
  { readonly contentDigest: string; readonly length: number }
>();

function digestNonSystemMessage(msg: Message): {
  readonly contentDigest: string;
  readonly length: number;
} {
  const cached = messageContentDigestCache.get(msg);
  if (cached) {
    return cached;
  }
  const serialized = serializeNonSystemMessageForFingerprint(msg);
  const entry = {
    contentDigest: createHash("sha256").update(serialized, "utf8").digest("hex"),
    length: serialized.length,
  };
  messageContentDigestCache.set(msg, entry);
  return entry;
}

/**
 * Computes O(1)-persisted salted rolling-chain hashes and character lengths for the final
 * outbound (post-privacy-masking) PI `Context`. Returns no raw text, tool descriptions,
 * file contents, or secrets.
 */
export function fingerprintOutboundContext(
  context: Context,
  salt: Uint8Array,
  previousMessageCount?: number,
): OutboundRequestSummary {
  const raw = context as {
    readonly systemPrompt?: string;
    readonly tools?: readonly Tool[];
    readonly messages?: readonly Message[];
  };
  const tools = raw.tools ?? [];
  const toolsSerialized = `[${tools.map(serializeToolForFingerprint).join(",")}]`;
  const toolsHash = saltedDigest(salt, toolsSerialized);
  const toolsLength = toolsSerialized.length;

  const messages = raw.messages ?? [];
  const systemParts: string[] = [];
  if (typeof raw.systemPrompt === "string" && raw.systemPrompt.length > 0) {
    systemParts.push(raw.systemPrompt);
  }

  let messageCount = 0;
  let cumLength = 0;
  const trackPrev = previousMessageCount !== undefined;
  let prevCumLength = 0;
  const digests: string[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      systemParts.push(serializeSystemMessageForFingerprint(msg));
    } else {
      const { contentDigest, length } = digestNonSystemMessage(msg);
      digests.push(contentDigest);
      if (trackPrev && messageCount < previousMessageCount!) {
        prevCumLength += length;
      }
      cumLength += length;
      messageCount += 1;
    }
  }

  const messagesPrefixHash = saltedDigest(
    salt,
    digests.length > 0 ? `m0\0${digests.join("\0")}` : "m0",
  );
  const prefixHashAtPrevCount = trackPrev
    ? (() => {
        const count = Math.min(messageCount, previousMessageCount!);
        return saltedDigest(
          salt,
          count > 0 ? `m0\0${digests.slice(0, count).join("\0")}` : "m0",
        );
      })()
    : undefined;
  const prefixLengthAtPrevCount = trackPrev ? prevCumLength : undefined;

  const systemJoined = systemParts.join("\n\0");
  const systemHash = saltedDigest(salt, systemJoined);
  const systemLength = systemJoined.length;

  return {
    systemHash,
    systemLength,
    toolsHash,
    toolsLength,
    messageCount,
    messagesPrefixHash,
    messagesPrefixLength: cumLength,
    ...(prefixHashAtPrevCount !== undefined ? { prefixHashAtPrevCount } : {}),
    ...(prefixLengthAtPrevCount !== undefined ? { prefixLengthAtPrevCount } : {}),
  };
}

export function extractOutboundUsageCounts(message: AssistantMessage): {
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
} {
  const u = message.usage;
  return {
    inputTokens:
      typeof u?.input === "number" && Number.isFinite(u.input)
        ? Math.max(0, Math.floor(u.input))
        : 0,
    cacheReadTokens:
      typeof u?.cacheRead === "number" && Number.isFinite(u.cacheRead)
        ? Math.max(0, Math.floor(u.cacheRead))
        : 0,
    cacheWriteTokens:
      typeof u?.cacheWrite === "number" && Number.isFinite(u.cacheWrite)
        ? Math.max(0, Math.floor(u.cacheWrite))
        : 0,
  };
}

/**
 * Compares the finalized outbound request fingerprint + usage against the session's previous
 * outbound request to determine whether an unexpected prompt-cache invalidation occurred and
 * attribute its root cause.
 */
export function evaluatePromptCacheOutcome(params: {
  readonly previous?: PromptCacheOutboundFingerprint;
  readonly observation: OutboundCacheObservation;
  readonly expectedReset?: ExpectedPrefixResetReason;
  readonly salt: Uint8Array;
}): {
  readonly nextFingerprint: PromptCacheOutboundFingerprint;
  readonly invalidation?: PromptCacheInvalidationRecord;
} {
  const { previous, observation, expectedReset } = params;
  const { summary, usage, timestamp, provider, model, retention, privacyPolicyHash } =
    observation;

  const totalObservedInput =
    usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
  const curCacheTotal = usage.cacheReadTokens + usage.cacheWriteTokens;
  const lastCacheTouchAt =
    curCacheTotal > 0 ? timestamp : (previous?.lastCacheTouchAt ?? timestamp);

  const nextFingerprint: PromptCacheOutboundFingerprint = {
    timestamp,
    lastCacheTouchAt,
    provider,
    model,
    ...(retention ? { retention } : {}),
    systemHash: summary.systemHash,
    systemLength: summary.systemLength,
    toolsHash: summary.toolsHash,
    toolsLength: summary.toolsLength,
    messageCount: summary.messageCount,
    messagesPrefixHash: summary.messagesPrefixHash,
    messagesPrefixLength: summary.messagesPrefixLength,
    privacyPolicyHash,
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
  };

  // First request of a session or empty/failed response without token accounting: never false-positive.
  if (!previous || totalObservedInput === 0) {
    return {
      nextFingerprint: totalObservedInput === 0 && previous ? previous : nextFingerprint,
    };
  }

  // Intentional prefix reset (compaction, handoff, user model switch, cwd move): suppress invalidation alert.
  if (expectedReset !== undefined) {
    return { nextFingerprint };
  }

  const prevCached = previous.cacheReadTokens + previous.cacheWriteTokens;
  // Providers/models that do not report prompt caching at all (or no prior cache established).
  if (prevCached <= 0) {
    return { nextFingerprint };
  }

  const privacyChanged = privacyPolicyHash !== previous.privacyPolicyHash;
  const toolsChanged = summary.toolsHash !== previous.toolsHash;
  const systemChanged = summary.systemHash !== previous.systemHash;

  const prevCount = previous.messageCount;
  const comparedPrefixHash =
    summary.prefixHashAtPrevCount ?? summary.messagesPrefixHash;
  const comparedPrefixLength =
    summary.prefixLengthAtPrevCount ?? summary.messagesPrefixLength;
  const historyChanged =
    summary.messageCount < prevCount ||
    comparedPrefixHash !== previous.messagesPrefixHash;

  const localPrefixChanged =
    privacyChanged || toolsChanged || systemChanged || historyChanged;

  const invalidated = localPrefixChanged
    ? usage.cacheReadTokens < prevCached * 0.9 ||
      (usage.cacheWriteTokens > 0 && usage.cacheReadTokens < prevCached)
    : usage.cacheReadTokens < prevCached * 0.8 &&
      (prevCached - usage.cacheReadTokens >= 100 || usage.cacheReadTokens === 0);

  if (!invalidated) {
    return { nextFingerprint };
  }

  const elapsedMs = Math.max(0, timestamp - previous.lastCacheTouchAt);
  const effectiveRetention = previous.retention ?? retention ?? "short";
  const ttlMs =
    effectiveRetention === "long" ? LONG_CACHE_TTL_MS : SHORT_CACHE_TTL_MS;

  let reason: PromptCacheInvalidationReason;
  let detail: string;
  if (privacyChanged) {
    reason = "privacy_policy";
    const affected: string[] = [];
    if (toolsChanged) affected.push("tools");
    if (systemChanged) affected.push("system");
    if (historyChanged) affected.push("history");
    detail = affected.length > 0 ? `privacy:${affected.join("+")}` : "privacy:policy";
  } else if (toolsChanged) {
    reason = "tools";
    detail = "tools_changed";
  } else if (systemChanged) {
    reason = "system_prompt";
    detail = "system_changed";
  } else if (historyChanged) {
    reason = "history_rewrite";
    detail =
      summary.messageCount < prevCount ? "history_truncated" : "history_mutated";
  } else if (elapsedMs >= ttlMs) {
    reason = "expired";
    detail = effectiveRetention === "long" ? "ttl_1h_exceeded" : "ttl_5m_exceeded";
  } else if (
    previous.provider &&
    previous.model &&
    (previous.provider !== provider || previous.model !== model)
  ) {
    reason = "unknown";
    detail = "model_changed_unmarked";
  } else if (previous.systemHash && previous.toolsHash) {
    reason = "upstream_miss";
    detail = "prefix_unchanged_within_ttl";
  } else {
    reason = "unknown";
    detail = "unclassified";
  }

  const invalidation: PromptCacheInvalidationRecord = {
    timestamp,
    reason,
    provider,
    model,
    systemHash: summary.systemHash,
    systemLength: summary.systemLength,
    previousSystemHash: previous.systemHash,
    previousSystemLength: previous.systemLength,
    toolsHash: summary.toolsHash,
    toolsLength: summary.toolsLength,
    previousToolsHash: previous.toolsHash,
    previousToolsLength: previous.toolsLength,
    messagesPrefixHash: comparedPrefixHash,
    messagesPrefixLength: comparedPrefixLength,
    previousMessagesPrefixHash: previous.messagesPrefixHash,
    previousMessagesPrefixLength: previous.messagesPrefixLength,
    messageCount: summary.messageCount,
    previousMessageCount: prevCount,
    privacyPolicyHash,
    previousPrivacyPolicyHash: previous.privacyPolicyHash,
    elapsedMs,
    inputTokens: usage.inputTokens,
    cacheReadTokens: usage.cacheReadTokens,
    cacheWriteTokens: usage.cacheWriteTokens,
    previousCacheTokens: prevCached,
    detail,
  };

  return { nextFingerprint, invalidation };
}

interface TrackedSessionState {
  fingerprint?: PromptCacheOutboundFingerprint;
  expectedReset?: ExpectedPrefixResetReason;
  onFingerprint?: (fp: PromptCacheOutboundFingerprint) => void;
  onInvalidation?: (rec: PromptCacheInvalidationRecord) => void;
}

/**
 * Per-runtime tracker that observes finalized (post-masking) outbound requests per sessionId,
 * updates O(1) persisted fingerprints, and emits value-free invalidation records.
 */
export class PromptCacheInvalidationTracker {
  private readonly salt: Uint8Array;
  private readonly sessions = new Map<string, TrackedSessionState>();

  constructor(options?: { readonly agentDir?: string; readonly salt?: Uint8Array }) {
    this.salt = options?.salt ?? loadOrCreateCacheHashSalt(options?.agentDir);
  }

  registerSession(
    sessionId: string,
    registration: SessionCacheTrackerRegistration,
  ): void {
    const existing = this.sessions.get(sessionId);
    this.sessions.set(sessionId, {
      fingerprint: registration.initialFingerprint ?? existing?.fingerprint,
      expectedReset: existing?.expectedReset,
      onFingerprint: registration.onFingerprint,
      onInvalidation: registration.onInvalidation,
    });
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  markExpectedReset(
    sessionId: string,
    reason: ExpectedPrefixResetReason,
  ): void {
    const state = this.sessions.get(sessionId);
    if (state) {
      state.expectedReset = reason;
    } else {
      this.sessions.set(sessionId, { expectedReset: reason });
    }
  }

  fingerprintContext(context: Context, sessionId?: string): OutboundRequestSummary {
    const prevCount = sessionId
      ? this.sessions.get(sessionId)?.fingerprint?.messageCount
      : undefined;
    return fingerprintOutboundContext(context, this.salt, prevCount);
  }

  recordCompletedOutbound(
    observation: OutboundCacheObservation,
  ): PromptCacheInvalidationRecord | undefined {
    const state = this.sessions.get(observation.sessionId);
    if (!state) {
      return undefined;
    }
    const expectedReset = state.expectedReset;
    const { nextFingerprint, invalidation } = evaluatePromptCacheOutcome({
      previous: state.fingerprint,
      observation,
      expectedReset,
      salt: this.salt,
    });
    const hasUsage =
      observation.usage.inputTokens +
        observation.usage.cacheReadTokens +
        observation.usage.cacheWriteTokens >
      0;
    if (hasUsage) {
      state.expectedReset = undefined;
      state.fingerprint = nextFingerprint;
      try {
        state.onFingerprint?.(nextFingerprint);
      } catch {
        // Never disrupt outbound streaming on telemetry failure.
      }
    }
    if (invalidation) {
      try {
        state.onInvalidation?.(invalidation);
      } catch {
        // Never disrupt outbound streaming on telemetry failure.
      }
    }
    return invalidation;
  }
}
