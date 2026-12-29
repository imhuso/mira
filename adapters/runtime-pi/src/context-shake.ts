import type {
  SessionShakeOptions,
  SessionShakeResult,
  SessionShakeTarget,
} from "@mira/runtime-api";

export const PI_ADDED_TO_TURN_CUSTOM_TYPE = "mira.added_to_turn";

export interface PiShakeEntry {
  readonly id: string;
  readonly type: string;
  readonly customType?: string;
  readonly data?: unknown;
  readonly targetId?: string;
  readonly replacement?: { readonly content: unknown } | null;
  readonly message?: {
    readonly role?: string;
    readonly toolCallId?: string;
    readonly toolName?: string;
    readonly content?: unknown;
  };
}

export interface PiShakeSessionManager {
  getBranch(): ReadonlyArray<PiShakeEntry>;
  getLeafId?(): string | null;
  buildContextEntries?(): ReadonlyArray<PiShakeEntry>;
  buildSessionContext?(): { readonly messages: unknown[] };
  appendCustomEntry?(customType: string, data?: unknown): string;
  appendContextEdit?(
    targetId: string,
    replacement: { readonly content: unknown } | null,
  ): string;
}

/**
 * Reads persisted `mira.added_to_turn` custom entries from a PI branch and
 * returns the exact entry IDs of user messages added mid-turn so turn counting
 * (rewind, context shake) skips them without relying on message text or memory.
 */
export function collectAddedToTurnEntryIds(
  branch: ReadonlyArray<PiShakeEntry>,
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of branch) {
    if (
      entry.type !== "custom" ||
      entry.customType !== PI_ADDED_TO_TURN_CUSTOM_TYPE
    ) {
      continue;
    }
    const data =
      entry.data && typeof entry.data === "object"
        ? (entry.data as { readonly targetEntryId?: unknown })
        : undefined;
    if (typeof data?.targetEntryId === "string" && data.targetEntryId.length > 0) {
      ids.add(data.targetEntryId);
    }
  }
  return ids;
}

export interface PiShakeAgentLike {
  readonly state?: {
    messages?: unknown[];
  };
  replaceMessages?(messages: unknown[]): void;
}

const DEFAULT_MIN_RESULT_CHARS = 4000;
const DEFAULT_KEEP_RECENT_TURNS = 2;
const CHARS_PER_TOKEN = 3.5;
const IMAGE_BASE_EQUIVALENT_CHARS = 3500; // ~1000 tokens per image

/**
 * Tool results whose outputs record code edits, decisions, or session/team state
 * and must never be shaken away when `target === "all"`.
 */
export const PROTECTED_SHAKE_TOOL_NAMES: ReadonlySet<string> = new Set([
  // Edit / write / mutation records
  "edit",
  "write",
  "ast_edit",
  "plan_write",
  "apply_patch",
  "multi_edit",
  "notebook_edit",
  // Decisions, status, coordination
  "ask",
  "report_outcome",
  "unattended_log",
  "enter_plan_mode",
  "exit_plan_mode",
  "team_mode",
  "todo",
  "set_session_note",
  "privacy",
  "yield",
]);

function isProtectedShakeToolName(toolName: string): boolean {
  return PROTECTED_SHAKE_TOOL_NAMES.has(toolName.trim().toLowerCase());
}

/**
 * Serializes a tool result's content into readable plain text for spill storage.
 * Returns `undefined` when empty or unserializable so shaking never fails.
 */
export function serializeToolResultForSpill(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content.length > 0 ? content : undefined;
  }
  if (Array.isArray(content)) {
    const lines: string[] = [];
    for (const block of content) {
      if (typeof block === "string") {
        lines.push(block);
        continue;
      }
      if (!block || typeof block !== "object") continue;
      const b = block as Record<string, unknown>;
      if (b.type === "text" && typeof b.text === "string") {
        lines.push(b.text);
      } else if (b.type === "image") {
        const mime = typeof b.mimeType === "string" ? b.mimeType : "image";
        const approxBytes =
          typeof b.data === "string" ? Math.round((b.data.length * 3) / 4) : 0;
        lines.push(
          approxBytes > 0
            ? `[image ${mime} ~${Math.max(1, Math.round(approxBytes / 1024))}KB]`
            : `[image ${mime}]`,
        );
      } else {
        try {
          lines.push(JSON.stringify(block));
        } catch {
          return undefined;
        }
      }
    }
    const joined = lines.join("\n");
    return joined.length > 0 ? joined : undefined;
  }
  if (content === null || content === undefined) {
    return undefined;
  }
  try {
    const serialized = JSON.stringify(content);
    return serialized && serialized.length > 0 ? serialized : undefined;
  } catch {
    return undefined;
  }
}

function formatApproxSize(chars: number): string {
  if (chars >= 1000) {
    return `${(chars / 1000).toFixed(1)}k chars`;
  }
  return `${chars} chars`;
}

function summarizeToolArgs(args: unknown): string {
  if (!args || typeof args !== "object") {
    return "";
  }
  const rec = args as Record<string, unknown>;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(rec)) {
    if (parts.length >= 3) break;
    if (typeof v === "string") {
      const compact = v.replace(/\s+/g, " ").trim();
      const clipped = compact.length > 48 ? `${compact.slice(0, 45)}…` : compact;
      parts.push(`${k}=${JSON.stringify(clipped)}`);
    } else if (typeof v === "number" || typeof v === "boolean") {
      parts.push(`${k}=${String(v)}`);
    }
  }
  return parts.join(", ");
}

function measureContentChars(content: unknown): number {
  if (typeof content === "string") {
    return content.length;
  }
  if (!Array.isArray(content)) {
    if (content === null || content === undefined) return 0;
    try {
      return JSON.stringify(content).length;
    } catch {
      return 0;
    }
  }
  let total = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const b = block as Record<string, unknown>;
    if (b.type === "text" && typeof b.text === "string") {
      total += b.text.length;
    } else if (b.type === "image") {
      const dataLen = typeof b.data === "string" ? b.data.length : 0;
      total += Math.max(IMAGE_BASE_EQUIVALENT_CHARS, Math.round(dataLen * 0.25));
    } else {
      try {
        total += JSON.stringify(block).length;
      } catch {
        // ignore unserializable block
      }
    }
  }
  return total;
}

function hasImageBlocks(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  return content.some(
    (b) => typeof b === "object" && b !== null && (b as { type?: unknown }).type === "image",
  );
}

function stripImagesFromContent(content: readonly unknown[]): {
  readonly nextContent: unknown[];
  readonly strippedCount: number;
  readonly freedChars: number;
} {
  const nextContent: unknown[] = [];
  let strippedCount = 0;
  let freedChars = 0;

  for (const block of content) {
    if (
      typeof block === "object" &&
      block !== null &&
      (block as { type?: unknown }).type === "image"
    ) {
      const b = block as { mimeType?: unknown; data?: unknown };
      const mime = typeof b.mimeType === "string" ? b.mimeType : "image";
      const approxBytes =
        typeof b.data === "string" ? Math.round((b.data.length * 3) / 4) : 0;
      const beforeChars = Math.max(
        IMAGE_BASE_EQUIVALENT_CHARS,
        typeof b.data === "string" ? Math.round(b.data.length * 0.25) : 0,
      );
      const placeholder =
        approxBytes > 0
          ? `[Image stripped by shake: ${mime}, ~${Math.max(1, Math.round(approxBytes / 1024))}KB]`
          : `[Image stripped by shake: ${mime}]`;
      nextContent.push({ type: "text", text: placeholder });
      strippedCount += 1;
      freedChars += Math.max(0, beforeChars - placeholder.length);
    } else {
      nextContent.push(block);
    }
  }

  return { nextContent, strippedCount, freedChars };
}

/**
 * Lossless, model-free context shaking for PI sessions using append-only
 * `context_edit` entries so raw transcript history remains intact while future
 * LLM context drops bulky older tool results and/or images.
 */
export async function shakePiSession(
  sessionManager: PiShakeSessionManager,
  agent: PiShakeAgentLike | undefined,
  options: SessionShakeOptions = {},
): Promise<SessionShakeResult> {
  const target: SessionShakeTarget =
    options.target === "images" ? "images" : "all";
  const preview = options.preview === true;
  const minResultChars =
    typeof options.minResultChars === "number" && options.minResultChars >= 0
      ? options.minResultChars
      : DEFAULT_MIN_RESULT_CHARS;
  const keepRecentTurns =
    typeof options.keepRecentTurns === "number" && options.keepRecentTurns >= 0
      ? Math.floor(options.keepRecentTurns)
      : DEFAULT_KEEP_RECENT_TURNS;

  if (typeof sessionManager.appendContextEdit !== "function") {
    return {
      target,
      shakenCount: 0,
      freedChars: 0,
      freedTokens: 0,
    };
  }

  const branch =
    typeof sessionManager.buildContextEntries === "function"
      ? sessionManager.buildContextEntries()
      : sessionManager.getBranch();

  // Track latest append-only context_edit per targetId so repeated shakes are idempotent.
  const latestEdits = new Map<string, { readonly content: unknown } | null>();
  for (const entry of branch) {
    if (entry.type === "context_edit" && typeof entry.targetId === "string") {
      latestEdits.set(entry.targetId, entry.replacement ?? null);
    }
  }

  // Collect toolCall metadata (name + arg summary) from assistant messages.
  const toolCallsById = new Map<
    string,
    { readonly name: string; readonly argsSummary: string }
  >();
  const messageEntries: PiShakeEntry[] = [];
  const userTurnEntryIndices: number[] = [];
  const addedToTurnEntryIds = collectAddedToTurnEntryIds(branch);

  for (const entry of branch) {
    if (entry.type !== "message" || !entry.message) continue;
    const msg = entry.message;
    const idx = messageEntries.length;
    messageEntries.push(entry);

    if (msg.role === "user" && !addedToTurnEntryIds.has(entry.id)) {
      userTurnEntryIndices.push(idx);
    } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
      for (const block of msg.content) {
        if (!block || typeof block !== "object") continue;
        const b = block as Record<string, unknown>;
        if (
          (b.type === "toolCall" || b.type === "tool_use") &&
          typeof b.id === "string" &&
          typeof b.name === "string"
        ) {
          toolCallsById.set(b.id, {
            name: b.name,
            argsSummary: summarizeToolArgs(b.arguments ?? b.input),
          });
        }
      }
    }
  }

  // Determine the cutoff message index: everything at or after cutoff is protected.
  const cutoffIdx =
    keepRecentTurns === 0
      ? messageEntries.length
      : userTurnEntryIndices.length <= keepRecentTurns
        ? 0
        : userTurnEntryIndices[userTurnEntryIndices.length - keepRecentTurns]!;

  let totalCharsBefore = 0;
  for (const entry of messageEntries) {
    const edit = latestEdits.get(entry.id);
    if (edit === null) continue;
    const effectiveContent = edit !== undefined ? edit.content : entry.message?.content;
    totalCharsBefore += measureContentChars(effectiveContent);
  }

  let shakenCount = 0;
  let freedChars = 0;

  for (let i = 0; i < cutoffIdx; i++) {
    const entry = messageEntries[i]!;
    const msg = entry.message!;
    const edit = latestEdits.get(entry.id);
    if (edit === null) continue;
    const effectiveContent = edit !== undefined ? edit.content : msg.content;

    if (target === "images") {
      if (
        (msg.role === "user" || msg.role === "toolResult") &&
        Array.isArray(effectiveContent) &&
        hasImageBlocks(effectiveContent)
      ) {
        const stripped = stripImagesFromContent(effectiveContent);
        if (stripped.strippedCount > 0) {
          if (!preview) {
            sessionManager.appendContextEdit(entry.id, {
              content: stripped.nextContent,
            });
          }
          shakenCount += stripped.strippedCount;
          freedChars += stripped.freedChars;
        }
      }
      continue;
    }

    // target === "all": preserve all user messages (including images) so user requirements stay intact.
    if (msg.role === "user") {
      continue;
    }

    if (msg.role === "toolResult") {
      const callMeta =
        typeof msg.toolCallId === "string"
          ? toolCallsById.get(msg.toolCallId)
          : undefined;
      const toolName =
        callMeta?.name ??
        (typeof msg.toolName === "string" ? msg.toolName : "tool");

      if (isProtectedShakeToolName(toolName)) {
        continue;
      }

      const charCount = measureContentChars(effectiveContent);
      const containsImages = hasImageBlocks(effectiveContent);
      if (charCount < minResultChars && !containsImages) {
        continue;
      }

      const argsPart = callMeta?.argsSummary ? `(${callMeta.argsSummary})` : "";
      const basePlaceholder = `[Shaken tool result: ${toolName}${argsPart} · original ${formatApproxSize(charCount)}]`;

      if (charCount <= basePlaceholder.length && !containsImages) {
        continue;
      }

      let placeholder = basePlaceholder;
      if (!preview && typeof options.spillOriginal === "function") {
        const serialized = serializeToolResultForSpill(effectiveContent);
        if (serialized) {
          try {
            const ref = await options.spillOriginal({
              toolName,
              ...(typeof msg.toolCallId === "string"
                ? { toolCallId: msg.toolCallId }
                : {}),
              text: serialized,
            });
            if (typeof ref === "string" && ref.trim().length > 0) {
              placeholder = `[Shaken tool result: ${toolName}${argsPart} · original ${formatApproxSize(charCount)} · read full output: ${ref.trim()}]`;
            }
          } catch {
            // Never abort shaking if storing the original output fails.
          }
        }
      }

      if (charCount <= placeholder.length && !containsImages) {
        continue;
      }

      if (!preview) {
        sessionManager.appendContextEdit(entry.id, {
          content: [{ type: "text", text: placeholder }],
        });
      }
      shakenCount += 1;
      freedChars += Math.max(0, charCount - placeholder.length);
    }
  }

  if (
    !preview &&
    shakenCount > 0 &&
    typeof sessionManager.buildSessionContext === "function"
  ) {
    const rebuilt = sessionManager.buildSessionContext();
    if (typeof agent?.replaceMessages === "function") {
      agent.replaceMessages(rebuilt.messages);
    } else if (agent?.state) {
      agent.state.messages = rebuilt.messages;
    }
  }

  const freedTokens = Math.round(freedChars / CHARS_PER_TOKEN);
  const tokensBefore = Math.round(totalCharsBefore / CHARS_PER_TOKEN);
  const tokensAfter = Math.max(0, tokensBefore - freedTokens);

  return {
    target,
    shakenCount,
    freedChars,
    freedTokens,
    ...(totalCharsBefore > 0 ? { tokensBefore, tokensAfter } : {}),
  };
}
