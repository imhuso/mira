import type {
  RuntimeEvent,
  ThinkingLevel,
  TokenUsage,
  ToolProgress,
} from "@mira/runtime-api";

const PI_THINKING_LEVELS: ReadonlySet<unknown> = new Set<ThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

const FILE_MUTATION_TOOLS = new Set([
  "edit",
  "edit_file",
  "write",
  "write_file",
  "create",
  "create_file",
  "delete",
  "delete_file",
  "remove_file",
  "replace",
  "multi_edit",
  "patch",
  "apply_patch",
]);

const CONDITIONAL_APPLY_MUTATION_TOOLS = new Set(["ast_edit", "lsp"]);
const INTERNAL_VIRTUAL_URI_RE = /^(?:agent|proc|mira|mira-dev|session):\/\//i;

export interface EventMapperLogger {
  debug?(message: string): void;
  info?(message: string): void;
  warn?(message: string): void;
}

export interface EventMapperOptions {
  /**
   * Resolves the active model's physical context window and last valid observed
   * prompt token count so runaway cumulative streaming `cacheRead` counters from
   * non-compliant proxies can be clamped before poisoning metrics or triggering
   * spurious auto-compaction.
   */
  readonly resolveContextBounds?: (
    message: Record<string, unknown>,
  ) => AssistantUsageBounds | undefined;
  /**
   * Resolves accurate dollar cost when a routing group has `$0` static pricing
   * (falling back to the physical `responseModel`/`servedModel` rates) or when a
   * proxy strips `cache_creation.ephemeral_1h_input_tokens` on 1h cache writes.
   */
  readonly resolveUsageCost?: (args: {
    readonly message: Record<string, unknown>;
    readonly tokens: TokenUsage;
    readonly reportedCost?: number;
    readonly cacheWrite1h?: number;
  }) => number | undefined;
  /** PI stamps `off` on models without reasoning; `false` drops that meaningless level. */
  readonly supportsThinking?: (
    message: Record<string, unknown>,
  ) => boolean | undefined;
}

type TrackedBlockKind = "text" | "thinking";

interface TrackedBlockState {
  readonly kind: TrackedBlockKind;
  emitted: string;
  snapshotMode: boolean;
  readonly redacted?: boolean;
}

export interface EventMapperState {
  readonly toolArgsById: Map<string, unknown>;
  readonly contentBlocksByIndex: Map<number, TrackedBlockState>;
  readonly unindexedKindsEmitted: Set<TrackedBlockKind>;
  lastErrorReason?: "aborted" | "error";
  lastErrorMessage?: string;
  usageEmittedForMessage?: boolean;
  lastResolvedModelKey?: string;
}

export function createEventMapperState(): EventMapperState {
  return {
    toolArgsById: new Map<string, unknown>(),
    contentBlocksByIndex: new Map<number, TrackedBlockState>(),
    unindexedKindsEmitted: new Set<TrackedBlockKind>(),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export interface AssistantUsageBounds {
  readonly contextWindow: number;
  readonly baselinePromptTokens?: number;
  /**
   * Lazily estimates the prompt actually sent (chars/4 over the live transcript).
   * Only invoked when `cacheRead` exceeds `input`, so the transcript scan is skipped
   * for ordinary turns.
   */
  readonly estimatePromptTokens?: () => number;
}

/**
 * Reported prompt above this multiple of the transcript estimate is treated as
 * proxy over-counting. chars/4 already overestimates, so 2x leaves wide headroom
 * for tool schemas and tokenizer variance.
 */
const PROMPT_ESTIMATE_TOLERANCE = 2;
/** Below this, inflated counters cannot reach any compaction threshold; skip the scan. */
const PROMPT_ESTIMATE_MIN_REPORTED = 64_000;

/**
 * Clamps impossible `cacheRead` counts emitted when an upstream OpenAI-compatible
 * proxy accumulates `cached_tokens` across every streamed SSE chunk (e.g. reporting
 * 4.1M `cacheRead` on a 262K-1M context model). Mutates `usage` in place so PI's
 * own post-turn auto-compaction threshold check sees the corrected `totalTokens`.
 */
const sanitizedUsageObjects = new WeakSet<object>();

export function sanitizeInflatedAssistantUsage(
  usage: Record<string, unknown>,
  bounds: AssistantUsageBounds,
  logger?: EventMapperLogger,
): boolean {
  if (sanitizedUsageObjects.has(usage)) {
    return false;
  }
  sanitizedUsageObjects.add(usage);
  const ctxWin = bounds.contextWindow;
  if (!Number.isFinite(ctxWin) || ctxWin <= 0) {
    return false;
  }
  const input = typeof usage.input === "number" ? Math.max(0, usage.input) : 0;
  const output = typeof usage.output === "number" ? Math.max(0, usage.output) : 0;
  const cacheRead =
    typeof usage.cacheRead === "number" ? Math.max(0, usage.cacheRead) : 0;
  const cacheWrite =
    typeof usage.cacheWrite === "number" ? Math.max(0, usage.cacheWrite) : 0;

  if (cacheRead <= ctxWin || input + cacheRead + cacheWrite <= ctxWin * 1.5) {
    return clampCacheReadToTranscriptEstimate(
      usage,
      { input, output, cacheRead, cacheWrite },
      bounds.estimatePromptTokens,
      logger,
    );
  }

  const maxPhysicalCacheRead = Math.max(0, ctxWin - input - cacheWrite);
  const baseline =
    typeof bounds.baselinePromptTokens === "number" &&
    bounds.baselinePromptTokens > 0
      ? bounds.baselinePromptTokens
      : undefined;
  const clampedCacheRead =
    baseline !== undefined
      ? Math.min(maxPhysicalCacheRead, baseline)
      : maxPhysicalCacheRead;

  usage.cacheRead = clampedCacheRead;
  if (typeof usage.totalTokens === "number") {
    usage.totalTokens = input + output + clampedCacheRead + cacheWrite;
  }
  logger?.warn?.(
    `[runtime-pi] Clamped inflated upstream cacheRead=${cacheRead} -> ${clampedCacheRead} (contextWindow=${ctxWin}, input=${input})`,
  );
  return true;
}

/**
 * Clamps `cacheRead` that stays inside the context window yet far exceeds the
 * transcript actually sent (proxies that add earlier requests' cached tokens to
 * each response). Without this, every turn after compaction re-crosses the
 * threshold and the session compacts in a loop.
 */
function clampCacheReadToTranscriptEstimate(
  usage: Record<string, unknown>,
  reported: {
    readonly input: number;
    readonly output: number;
    readonly cacheRead: number;
    readonly cacheWrite: number;
  },
  estimatePromptTokens: (() => number) | undefined,
  logger?: EventMapperLogger,
): boolean {
  const { input, output, cacheRead, cacheWrite } = reported;
  const reportedPrompt = input + cacheRead + cacheWrite;
  if (
    !estimatePromptTokens ||
    cacheRead <= input ||
    reportedPrompt < PROMPT_ESTIMATE_MIN_REPORTED
  ) {
    return false;
  }
  const estimate = estimatePromptTokens();
  if (
    !Number.isFinite(estimate) ||
    estimate <= 0 ||
    reportedPrompt <= estimate * PROMPT_ESTIMATE_TOLERANCE
  ) {
    return false;
  }
  const clampedCacheRead = Math.max(0, Math.round(estimate) - input - cacheWrite);
  usage.cacheRead = clampedCacheRead;
  if (typeof usage.totalTokens === "number") {
    usage.totalTokens = input + output + clampedCacheRead + cacheWrite;
  }
  logger?.warn?.(
    `[runtime-pi] Clamped upstream cacheRead=${cacheRead} -> ${clampedCacheRead} (transcript estimate=${Math.round(estimate)}, input=${input})`,
  );
  return true;
}

function extractUsage(
  message: unknown,
  logger?: EventMapperLogger,
  options?: EventMapperOptions,
): {
  tokens: TokenUsage;
  cost?: number;
  thinkingLevel?: ThinkingLevel;
} | null {
  if (!isRecord(message) || !isRecord(message.usage)) {
    return null;
  }
  const usage = message.usage;
  const bounds = options?.resolveContextBounds?.(message);
  if (bounds) {
    sanitizeInflatedAssistantUsage(usage, bounds, logger);
  }
  const inputTokens = typeof usage.input === "number" ? usage.input : 0;
  const outputTokens = typeof usage.output === "number" ? usage.output : 0;
  const cacheReadTokens =
    typeof usage.cacheRead === "number" ? usage.cacheRead : undefined;
  const cacheWriteTokens =
    typeof usage.cacheWrite === "number" ? usage.cacheWrite : undefined;
  const reasoningTokens =
    typeof usage.reasoning === "number" && usage.reasoning > 0
      ? usage.reasoning
      : undefined;

  let cost: number | undefined;
  if (isRecord(usage.cost) && typeof usage.cost.total === "number") {
    cost = usage.cost.total;
  } else if (typeof usage.cost === "number") {
    cost = usage.cost;
  }

  const tokens: TokenUsage = {
    inputTokens,
    outputTokens,
    ...(cacheReadTokens !== undefined ? { cacheReadTokens } : {}),
    ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    ...(reasoningTokens !== undefined ? { reasoningTokens } : {}),
  };

  if (options?.resolveUsageCost) {
    const resolvedCost = options.resolveUsageCost({
      message,
      tokens,
      ...(cost !== undefined ? { reportedCost: cost } : {}),
      ...(typeof usage.cacheWrite1h === "number"
        ? { cacheWrite1h: usage.cacheWrite1h }
        : {}),
    });
    if (typeof resolvedCost === "number" && Number.isFinite(resolvedCost)) {
      cost = resolvedCost;
    }
  }

  const thinkingLevel =
    PI_THINKING_LEVELS.has(message.thinkingLevel) &&
    options?.supportsThinking?.(message) !== false
      ? (message.thinkingLevel as ThinkingLevel)
      : undefined;

  return {
    tokens,
    ...(cost !== undefined ? { cost } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
  };
}

function extractResolvedModelEvent(
  message: unknown,
  state: EventMapperState,
): Extract<RuntimeEvent, { readonly type: "model.resolved" }> | null {
  if (!isRecord(message)) return null;
  const rawServed =
    typeof message.servedModel === "string"
      ? message.servedModel.trim()
      : typeof message.responseModel === "string"
        ? message.responseModel.trim()
        : "";
  if (!rawServed) return null;
  const via =
    typeof message.model === "string" && message.model.trim().length > 0
      ? message.model.trim()
      : undefined;
  if (via && (rawServed === via || rawServed.endsWith(`/${via}`))) {
    return null;
  }
  if (/(^|\/)(group|auto)\//.test(rawServed)) {
    return null;
  }
  // Only treat as a routed/resolved upstream model when it includes a provider
  // prefix (e.g. `cursor/composer-2.5`) or differs from a routing-group request id.
  if (
    !rawServed.includes("/") &&
    (!via || (!via.startsWith("group/") && !via.startsWith("auto/")))
  ) {
    return null;
  }
  const responseId =
    typeof message.responseId === "string" && message.responseId.trim().length > 0
      ? message.responseId.trim()
      : undefined;
  const dedupeKey = `${via ?? ""}|${rawServed}|${responseId ?? ""}`;
  if (state.lastResolvedModelKey === dedupeKey) {
    return null;
  }
  state.lastResolvedModelKey = dedupeKey;
  return {
    type: "model.resolved",
    servedModel: rawServed,
    ...(via ? { via } : {}),
    ...(responseId ? { responseId } : {}),
  };
}

function extractErrorMessage(value: unknown): string | undefined {
  if (typeof value === "string" && value.length > 0) {
    return value;
  }
  if (isRecord(value)) {
    if (typeof value.errorMessage === "string" && value.errorMessage.length > 0) {
      return value.errorMessage;
    }
    if (typeof value.message === "string" && value.message.length > 0) {
      return value.message;
    }
    if (Array.isArray(value.content)) {
      const texts = value.content
        .filter((item): item is { type: "text"; text: string } =>
          isRecord(item) && item.type === "text" && typeof item.text === "string",
        )
        .map((item) => item.text);
      if (texts.length > 0) {
        return texts.join("\n");
      }
    }
  }
  return undefined;
}

function extractResultText(value: unknown): string {
  if (typeof value === "string") return value;
  if (!isRecord(value)) return "";
  if (typeof value.text === "string") return value.text;
  if (Array.isArray(value.content)) {
    return value.content
      .filter(
        (item): item is { type: "text"; text: string } =>
          isRecord(item) && item.type === "text" && typeof item.text === "string",
      )
      .map((item) => item.text)
      .join("\n");
  }
  return "";
}

function normalizeCandidateChangedPath(raw: string): string | undefined {
  let cleaned = raw.trim();
  if (!cleaned) return undefined;
  const arrowIdx = cleaned.indexOf("->");
  if (arrowIdx >= 0) {
    cleaned = cleaned.slice(arrowIdx + 2).trim();
  }
  cleaned = cleaned.replace(/#[a-fA-F0-9]{4}$/, "").trim();
  if (!cleaned || cleaned === "/dev/null" || INTERNAL_VIRTUAL_URI_RE.test(cleaned)) {
    return undefined;
  }
  return cleaned;
}

export function extractChangedFilePaths(
  toolName: string,
  args: unknown,
  output?: unknown,
): string[] {
  const lower = toolName.trim().toLowerCase();
  const isDirectMutation = FILE_MUTATION_TOOLS.has(lower);
  const isConditionalApply =
    CONDITIONAL_APPLY_MUTATION_TOOLS.has(lower) &&
    isRecord(args) &&
    args.apply === true;
  if (!isDirectMutation && !isConditionalApply) {
    return [];
  }

  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (candidate: string | undefined) => {
    if (!candidate) return;
    const norm = normalizeCandidateChangedPath(candidate);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    ordered.push(norm);
  };

  // 1. Parse authoritative tool output summary headers first when present (`[path#TAG] (+A -D)`, `(deleted)`, `(moved)`).
  const outText = extractResultText(output);
  if (outText) {
    const outHeaderRe =
      /^\[([^\]\r\n]+?)\]\s+(?:\(\+\d+\s+-\d+\)|\(deleted\)|\(moved\)|Wrote\s+\d+\s+lines)/gm;
    for (const m of outText.matchAll(outHeaderRe)) {
      push(m[1]);
    }
  }

  if (isRecord(args)) {
    // 2. Parse multi-file patch / apply_patch inputs (`[path#TAG]`, `MOVE -> dest`, `*** Update File: ...`, `+++ b/...`).
    const patchSource =
      typeof args.patch === "string" && args.patch.trim().length > 0
        ? args.patch
        : typeof args.input === "string" && args.input.trim().length > 0
          ? args.input
          : undefined;
    if (patchSource) {
      const normalizedPatch = patchSource.replace(/\r\n/g, "\n");
      let currentHeaderPath: string | undefined;
      for (const rawLine of normalizedPatch.split("\n")) {
        const trimmed = rawLine.trim();
        const bracketM = /^\[([^\]#\r\n]+?)(?:#[a-fA-F0-9]{4})?\]$/.exec(trimmed);
        if (bracketM) {
          if (currentHeaderPath) push(currentHeaderPath);
          currentHeaderPath = bracketM[1];
          continue;
        }
        const moveM = /^MOVE\s+->\s*(.+)$/i.exec(trimmed);
        if (moveM) {
          currentHeaderPath = moveM[1];
          continue;
        }
        const codexM =
          /^\*\*\*\s+(?:Add|Update|Delete)\s+File:\s+(.+)$/i.exec(trimmed) ??
          /^\*\*\*\s+Move\s+to:\s+(.+)$/i.exec(trimmed);
        if (codexM) {
          push(codexM[1]);
          continue;
        }
        if (rawLine.startsWith("+++ b/")) {
          push(rawLine.slice(6));
        }
      }
      if (currentHeaderPath) {
        push(currentHeaderPath);
      }
    }

    // 3. Direct path argument (skip directory-capable scan path on `ast_edit`).
    if (lower !== "ast_edit") {
      for (const key of ["path", "file_path", "filePath", "Path", "TargetFile"]) {
        const val = args[key];
        if (typeof val === "string" && val.length > 0) {
          push(val);
          break;
        }
      }
    }
  }

  return ordered;
}

/**
 * Translates a raw PI AgentSessionEvent into zero or more Mira RuntimeEvents.
 * Unrecognized events are dropped (and optionally logged) so no PI-specific
 * event shapes leak across @mira/runtime-api.
 */
function isToolProgress(value: unknown): value is ToolProgress {
  if (!isRecord(value) || typeof value.kind !== "string") {
    return false;
  }
  switch (value.kind) {
    case "steps":
      return Array.isArray(value.steps);
    case "stream":
      return (
        (value.stream === "stdout" || value.stream === "stderr") &&
        typeof value.chunk === "string"
      );
    case "todo":
      return Array.isArray(value.items);
    case "subagent":
      return (
        typeof value.agentId === "string" &&
        (value.status === "running" ||
          value.status === "done" ||
          value.status === "error")
      );
    case "waiting":
      return (
        value.wait === null ||
        (isRecord(value.wait) &&
          value.wait.reason === "heavy_slot" &&
          typeof value.wait.since === "number" &&
          typeof value.wait.limit === "number" &&
          typeof value.wait.ahead === "number" &&
          Array.isArray(value.wait.holders))
      );
    default:
      return false;
  }
}

function extractToolProgress(output: unknown): ToolProgress | undefined {
  if (!isRecord(output)) {
    return undefined;
  }
  if (isToolProgress(output)) {
    return output;
  }
  const details = output.details;
  if (isRecord(details) && isToolProgress(details.__miraProgress)) {
    return details.__miraProgress;
  }
  return undefined;
}

const TURN_CONTEXT_BLOCK_RE =
  /<turn_context>\n[\s\S]*?\n<\/turn_context>(?:\n\n|\n|$)/g;

/**
 * Removes runtime `<turn_context>` blocks from text derived from the PI
 * transcript. User prompts carry the block into PI's session file, and the
 * only transcript-derived text Mira shows users is the compaction summary
 * (PI's summarizer reads the raw user messages); history, export, titles and
 * recaps read Mira's own event store, which never contains the block.
 */
export function stripTurnContextBlocks(text: string): string {
  return text.includes("<turn_context>")
    ? text.replace(TURN_CONTEXT_BLOCK_RE, "").trim()
    : text;
}

function isValidContentIndex(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function makeDeltaEvent(
  kind: TrackedBlockKind,
  text: string,
): Extract<RuntimeEvent, { readonly type: "text.delta" | "thinking.delta" }> {
  return kind === "text"
    ? { type: "text.delta", text }
    : { type: "thinking.delta", text };
}

function readPartialBlock(
  message: unknown,
  contentIndex: number,
  expectedKind: TrackedBlockKind,
): { readonly text: string; readonly redacted: boolean } | undefined {
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return undefined;
  }
  const block = message.content[contentIndex];
  if (!isRecord(block)) {
    return undefined;
  }
  if (expectedKind === "text") {
    if (block.type !== "text" || typeof block.text !== "string") {
      return undefined;
    }
    return { text: block.text, redacted: false };
  }
  if (block.type !== "thinking") {
    return undefined;
  }
  if (block.redacted === true) {
    return { text: "", redacted: true };
  }
  if (typeof block.thinking !== "string") {
    return undefined;
  }
  return { text: block.thinking, redacted: false };
}

function isRedactedThinkingBlock(
  message: unknown,
  contentIndex: number,
): boolean {
  return readPartialBlock(message, contentIndex, "thinking")?.redacted === true;
}

function resetMessageContentState(state: EventMapperState): void {
  state.contentBlocksByIndex.clear();
  state.unindexedKindsEmitted.clear();
}

function reconcileBlock(
  state: EventMapperState,
  contentIndex: number,
  kind: TrackedBlockKind,
  finalText: string,
  events: RuntimeEvent[],
  logger: EventMapperLogger | undefined,
  clearErrorOnEmit: boolean,
): void {
  if (finalText.length === 0) {
    return;
  }
  const tracked = state.contentBlocksByIndex.get(contentIndex);
  if (tracked) {
    if (tracked.redacted || tracked.kind !== kind) {
      return;
    }
    const emitted = tracked.emitted;
    if (finalText === emitted || emitted.startsWith(finalText)) {
      return;
    }
    if (finalText.startsWith(emitted)) {
      const remainder = finalText.slice(emitted.length);
      tracked.emitted = finalText;
      if (clearErrorOnEmit) {
        state.lastErrorReason = undefined;
        state.lastErrorMessage = undefined;
      }
      events.push(makeDeltaEvent(kind, remainder));
      return;
    }
    logger?.warn?.(
      `[runtime-pi] Skipped diverged ${kind} reconciliation at index=${contentIndex} (emittedLen=${emitted.length}, finalLen=${finalText.length})`,
    );
    return;
  }

  if (state.unindexedKindsEmitted.has(kind)) {
    return;
  }
  state.contentBlocksByIndex.set(contentIndex, {
    kind,
    emitted: finalText,
    snapshotMode: false,
  });
  if (clearErrorOnEmit) {
    state.lastErrorReason = undefined;
    state.lastErrorMessage = undefined;
  }
  events.push(makeDeltaEvent(kind, finalText));
}

function reconcileAssistantMessage(
  message: unknown,
  state: EventMapperState,
  events: RuntimeEvent[],
  logger: EventMapperLogger | undefined,
  clearErrorOnEmit: boolean,
): void {
  if (!isRecord(message) || !Array.isArray(message.content)) {
    return;
  }
  for (let i = 0; i < message.content.length; i++) {
    const block = message.content[i];
    if (!isRecord(block)) continue;
    if (block.type === "text" && typeof block.text === "string") {
      reconcileBlock(state, i, "text", block.text, events, logger, clearErrorOnEmit);
    } else if (block.type === "thinking") {
      if (block.redacted === true) continue;
      if (typeof block.thinking === "string") {
        reconcileBlock(state, i, "thinking", block.thinking, events, logger, clearErrorOnEmit);
      }
    }
  }
}

export function mapPiEvent(
  rawEvent: unknown,
  state: EventMapperState,
  logger?: EventMapperLogger,
  options?: EventMapperOptions,
): RuntimeEvent[] {
  if (!isRecord(rawEvent) || typeof rawEvent.type !== "string") {
    return [];
  }

  switch (rawEvent.type) {
    case "message_update": {
      const assistantEvent = rawEvent.assistantMessageEvent;
      if (!isRecord(assistantEvent) || typeof assistantEvent.type !== "string") {
        return [];
      }
      const events: RuntimeEvent[] = [];
      const resolvedEvent =
        extractResolvedModelEvent(assistantEvent.partial, state) ??
        extractResolvedModelEvent(assistantEvent.message, state) ??
        extractResolvedModelEvent(rawEvent.message, state);
      if (resolvedEvent) {
        events.push(resolvedEvent);
      }
      switch (assistantEvent.type) {
        case "text_start":
        case "thinking_start": {
          const kind: TrackedBlockKind =
            assistantEvent.type === "text_start" ? "text" : "thinking";
          const contentIndex = assistantEvent.contentIndex;
          if (!isValidContentIndex(contentIndex)) {
            return events;
          }
          const partialBlock = readPartialBlock(
            assistantEvent.partial,
            contentIndex,
            kind,
          );
          if (partialBlock?.redacted) {
            state.contentBlocksByIndex.set(contentIndex, {
              kind,
              emitted: "",
              snapshotMode: false,
              redacted: true,
            });
            return events;
          }
          const initialText = partialBlock?.text ?? "";
          if (initialText.length > 0) {
            // Partial already holds text (start head or shared mutable partial
            // updated by queued deltas); switch to snapshot mode to avoid duplicates.
            state.contentBlocksByIndex.set(contentIndex, {
              kind,
              emitted: initialText,
              snapshotMode: true,
            });
            state.lastErrorReason = undefined;
            state.lastErrorMessage = undefined;
            events.push(makeDeltaEvent(kind, initialText));
          } else {
            state.contentBlocksByIndex.set(contentIndex, {
              kind,
              emitted: "",
              snapshotMode: false,
            });
          }
          return events;
        }
        case "text_delta":
        case "thinking_delta": {
          const kind: TrackedBlockKind =
            assistantEvent.type === "text_delta" ? "text" : "thinking";
          const delta =
            typeof assistantEvent.delta === "string" ? assistantEvent.delta : "";
          const contentIndex = assistantEvent.contentIndex;
          if (!isValidContentIndex(contentIndex)) {
            if (delta.length > 0) {
              state.unindexedKindsEmitted.add(kind);
              state.lastErrorReason = undefined;
              state.lastErrorMessage = undefined;
              events.push(makeDeltaEvent(kind, delta));
            }
            return events;
          }
          let tracked = state.contentBlocksByIndex.get(contentIndex);
          if (
            tracked?.redacted ||
            (kind === "thinking" &&
              isRedactedThinkingBlock(assistantEvent.partial, contentIndex))
          ) {
            return events;
          }
          if (!tracked) {
            tracked = { kind, emitted: "", snapshotMode: false };
            state.contentBlocksByIndex.set(contentIndex, tracked);
          } else if (tracked.kind !== kind) {
            return events;
          }
          if (!tracked.snapshotMode) {
            if (delta.length > 0) {
              tracked.emitted += delta;
              state.lastErrorReason = undefined;
              state.lastErrorMessage = undefined;
              events.push(makeDeltaEvent(kind, delta));
            }
            return events;
          }
          const partialBlock = readPartialBlock(
            assistantEvent.partial,
            contentIndex,
            kind,
          );
          if (partialBlock && !partialBlock.redacted) {
            const snapshotText = partialBlock.text;
            if (
              snapshotText.length > tracked.emitted.length &&
              snapshotText.startsWith(tracked.emitted)
            ) {
              const remainder = snapshotText.slice(tracked.emitted.length);
              tracked.emitted = snapshotText;
              state.lastErrorReason = undefined;
              state.lastErrorMessage = undefined;
              events.push(makeDeltaEvent(kind, remainder));
            }
          }
          return events;
        }
        case "text_end":
        case "thinking_end": {
          const kind: TrackedBlockKind =
            assistantEvent.type === "text_end" ? "text" : "thinking";
          const contentIndex = assistantEvent.contentIndex;
          if (!isValidContentIndex(contentIndex)) {
            return events;
          }
          if (
            kind === "thinking" &&
            isRedactedThinkingBlock(assistantEvent.partial, contentIndex)
          ) {
            return events;
          }
          const content =
            typeof assistantEvent.content === "string"
              ? assistantEvent.content
              : "";
          reconcileBlock(
            state,
            contentIndex,
            kind,
            content,
            events,
            logger,
            true,
          );
          return events;
        }
        case "done": {
          state.lastErrorReason = undefined;
          state.lastErrorMessage = undefined;
          reconcileAssistantMessage(
            assistantEvent.message,
            state,
            events,
            logger,
            true,
          );
          const usage = extractUsage(assistantEvent.message, logger, options);
          if (usage) {
            state.usageEmittedForMessage = true;
            events.push({ type: "usage", ...usage });
          }
          return events;
        }
        case "error": {
          state.lastErrorReason =
            assistantEvent.reason === "aborted" ? "aborted" : "error";
          state.lastErrorMessage = extractErrorMessage(assistantEvent.error);
          return events;
        }
        default:
          return events;
      }
    }

    case "tool_execution_start": {
      const id = typeof rawEvent.toolCallId === "string" ? rawEvent.toolCallId : "";
      const name = typeof rawEvent.toolName === "string" ? rawEvent.toolName : "";
      const input = rawEvent.args;
      if (id) {
        state.toolArgsById.set(id, input);
      }
      return [{ type: "tool.start", id, name, input }];
    }

    case "tool_execution_end": {
      const id = typeof rawEvent.toolCallId === "string" ? rawEvent.toolCallId : "";
      const name = typeof rawEvent.toolName === "string" ? rawEvent.toolName : "";
      const isError = rawEvent.isError === true;
      const output = rawEvent.result;
      const args = state.toolArgsById.get(id);
      state.toolArgsById.delete(id);

      const errorText = isError
        ? (extractErrorMessage(output) ?? `Tool "${name}" failed`)
        : undefined;

      const events: RuntimeEvent[] = [
        {
          type: "tool.end",
          id,
          output,
          ...(errorText !== undefined ? { error: errorText } : {}),
        },
      ];

      if (!isError) {
        for (const changedPath of extractChangedFilePaths(name, args, output)) {
          events.push({ type: "file.changed", path: changedPath });
        }
      }
      return events;
    }

    case "agent_end": {
      if (rawEvent.willRetry === true) {
        return [];
      }
      const reason = state.lastErrorReason ?? "done";
      const error = state.lastErrorMessage;
      state.lastErrorReason = undefined;
      state.lastErrorMessage = undefined;
      state.lastResolvedModelKey = undefined;
      resetMessageContentState(state);
      return [
        {
          type: "turn.end",
          reason,
          ...(error !== undefined ? { error } : {}),
        },
      ];
    }

    case "message_end": {
      // PI reports provider failures (HTTP errors, missing keys, upstream
      // rejections) and final usage on the final assistant message, not always
      // via an assistantMessageEvent "done"/"error".
      const message = rawEvent.message;
      const emitted = state.usageEmittedForMessage === true;
      state.usageEmittedForMessage = false;
      const events: RuntimeEvent[] = [];
      if (isRecord(message) && message.role === "assistant") {
        const resolvedEvent = extractResolvedModelEvent(message, state);
        if (resolvedEvent) {
          events.push(resolvedEvent);
        }
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          state.lastErrorReason = message.stopReason;
          state.lastErrorMessage =
            extractErrorMessage(message) ?? state.lastErrorMessage;
        }
        reconcileAssistantMessage(message, state, events, logger, false);
        if (!emitted) {
          const usage = extractUsage(message, logger, options);
          if (usage) {
            events.push({ type: "usage", ...usage });
          }
        }
      }
      state.lastResolvedModelKey = undefined;
      resetMessageContentState(state);
      return events;
    }

    case "tool_execution_update":
    case "tool_stream_update":
    case "bash_execution_update": {
      const id =
        typeof rawEvent.toolCallId === "string"
          ? rawEvent.toolCallId
          : typeof rawEvent.id === "string"
            ? rawEvent.id
            : "";
      const output =
        rawEvent.partialResult ?? rawEvent.output ?? rawEvent.result;
      if (!id || output === undefined) {
        return [];
      }
      const progress = extractToolProgress(output);
      return [
        {
          type: "tool.update",
          id,
          output,
          ...(progress ? { progress } : {}),
        },
      ];
    }

    case "message_start": {
      state.usageEmittedForMessage = false;
      resetMessageContentState(state);
      return [];
    }

    case "compaction_start": {
      const reason =
        typeof rawEvent.reason === "string" ? rawEvent.reason : "threshold";
      return [
        {
          type: "compaction.start",
          automatic: reason !== "manual",
        },
      ];
    }

    case "compaction_end": {
      const reason =
        typeof rawEvent.reason === "string" ? rawEvent.reason : "threshold";
      const result =
        rawEvent.result && typeof rawEvent.result === "object"
          ? (rawEvent.result as Record<string, unknown>)
          : undefined;
      const summary =
        typeof result?.summary === "string"
          ? stripTurnContextBlocks(result.summary.trim()) || undefined
          : undefined;
      const tokensBefore =
        typeof result?.tokensBefore === "number"
          ? result.tokensBefore
          : undefined;
      const tokensAfter =
        typeof result?.tokensAfter === "number"
          ? result.tokensAfter
          : undefined;
      const error =
        typeof rawEvent.errorMessage === "string" && rawEvent.errorMessage.trim()
          ? rawEvent.errorMessage.trim()
          : rawEvent.aborted === true
            ? "Compaction aborted"
            : undefined;
      return [
        {
          type: "compaction.end",
          automatic: reason !== "manual",
          ...(tokensBefore !== undefined ? { tokensBefore } : {}),
          ...(tokensAfter !== undefined ? { tokensAfter } : {}),
          ...(summary !== undefined ? { summary } : {}),
          ...(error !== undefined ? { error } : {}),
        },
      ];
    }

    case "auto_retry_start": {
      const attempt =
        typeof rawEvent.attempt === "number" && Number.isFinite(rawEvent.attempt)
          ? rawEvent.attempt
          : 1;
      const maxAttempts =
        typeof rawEvent.maxAttempts === "number" && Number.isFinite(rawEvent.maxAttempts)
          ? rawEvent.maxAttempts
          : undefined;
      const delayMs =
        typeof rawEvent.delayMs === "number" && Number.isFinite(rawEvent.delayMs)
          ? rawEvent.delayMs
          : undefined;
      const reason =
        typeof rawEvent.errorMessage === "string" && rawEvent.errorMessage.trim()
          ? rawEvent.errorMessage.trim()
          : typeof rawEvent.reason === "string" && rawEvent.reason.trim()
            ? rawEvent.reason.trim()
            : undefined;
      return [
        {
          type: "retry.start",
          attempt,
          ...(maxAttempts !== undefined ? { maxAttempts } : {}),
          ...(delayMs !== undefined ? { delayMs } : {}),
          ...(reason ? { reason } : {}),
        },
      ];
    }

    case "auto_retry_end": {
      const attempt =
        typeof rawEvent.attempt === "number" && Number.isFinite(rawEvent.attempt)
          ? rawEvent.attempt
          : undefined;
      const succeeded = rawEvent.success === true || rawEvent.succeeded === true;
      const error =
        typeof rawEvent.finalError === "string" && rawEvent.finalError.trim()
          ? rawEvent.finalError.trim()
          : typeof rawEvent.error === "string" && rawEvent.error.trim()
            ? rawEvent.error.trim()
            : undefined;
      return [
        {
          type: "retry.end",
          ...(attempt !== undefined ? { attempt } : {}),
          succeeded,
          ...(error ? { error } : {}),
        },
      ];
    }

    case "agent_start":
    case "agent_pause":
    case "agent_settled":
    case "turn_start":
    case "turn_end":
    case "entry_appended":
    case "queue_update":
    case "session_info_changed":
    case "thinking_level_changed":
      // Known lifecycle events that do not map to a RuntimeEvent delta.
      return [];

    default:
      logger?.debug?.(`[runtime-pi] Dropping unrecognized PI event: ${rawEvent.type}`);
      return [];
  }
}
