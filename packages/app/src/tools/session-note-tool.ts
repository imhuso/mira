import type { Kernel } from "@mira/kernel";
import {
  TOOL_EXTENSION_POINT,
  type ToolCall,
  type ToolContext,
  type ToolDefinition,
  type ToolProvider,
  type ToolResult,
} from "@mira/tool-api";
import {
  SESSION_NOTE_MAX_LENGTH,
  type SessionNote,
  type SessionNoteAuthor,
} from "@mira/ui-api";

export const CORE_SESSION_NOTE_TOOL_PROVIDER_ID = "mira.core.session-note";

export const SESSION_NOTE_TOOL_DEFINITION: ToolDefinition = {
  name: "set_session_note",
  description:
    "Attach or update a short plain-text note (up to 500 chars) on the current session to record why work paused or what the next step is. Refuses to overwrite an existing user-authored note.",
  toolClass: "read-only",
  display: {
    title: {
      zh: "会话备注",
      en: "Session Note",
    },
    verb: {
      zh: "已记录会话备注",
      en: "Updated session note",
    },
    runningVerb: {
      zh: "正在记录会话备注",
      en: "Updating session note",
    },
    summaryArgs: ["text"],
  },
  inputSchema: {
    type: "object",
    required: ["text"],
    properties: {
      text: {
        type: "string",
        description: `Plain-text note body (1..${SESSION_NOTE_MAX_LENGTH} characters).`,
      },
    },
  },
};

interface NoteSessionServiceLike {
  getSession(sessionId: string): { readonly parentSessionId?: string } | undefined;
  setSessionNote(
    sessionId: string,
    text: string,
    author?: SessionNoteAuthor,
  ): {
    readonly sessionId: string;
    readonly note: SessionNote;
    readonly updated: boolean;
    readonly reason?: "user_note_exists";
  };
}

export function createCoreSessionNoteToolProvider(kernel: Kernel): ToolProvider {
  return {
    id: CORE_SESSION_NOTE_TOOL_PROVIDER_ID,
    listTools(): readonly ToolDefinition[] {
      return [SESSION_NOTE_TOOL_DEFINITION];
    },
    async callTool(call: ToolCall, ctx?: ToolContext): Promise<ToolResult> {
      if (call.name !== SESSION_NOTE_TOOL_DEFINITION.name) {
        return {
          isError: true,
          content: [
            { type: "text", text: `Unknown session note tool: ${call.name}` },
          ],
        };
      }
      const metaSessionId =
        typeof ctx?.metadata?.sessionId === "string"
          ? ctx.metadata.sessionId
          : undefined;
      const directSessionId =
        typeof (ctx as { sessionId?: unknown } | undefined)?.sessionId ===
        "string"
          ? (ctx as { sessionId: string }).sessionId
          : undefined;
      const sessionId = metaSessionId ?? directSessionId;
      if (!sessionId || sessionId === "default") {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "set_session_note requires an active session context",
            },
          ],
        };
      }
      const sessions = kernel.services.tryGet<NoteSessionServiceLike>("sessions");
      if (!sessions) {
        return {
          isError: true,
          content: [
            { type: "text", text: "SessionService is not available" },
          ],
        };
      }
      const session = sessions.getSession(sessionId);
      if (session?.parentSessionId) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: "set_session_note is only available in the main session",
            },
          ],
        };
      }
      const args =
        call.arguments && typeof call.arguments === "object"
          ? (call.arguments as Record<string, unknown>)
          : {};
      const text = typeof args.text === "string" ? args.text.trim() : "";
      if (!text) {
        return {
          isError: true,
          content: [
            { type: "text", text: "text must be a non-empty string" },
          ],
        };
      }
      const charCount = Array.from(text).length;
      if (charCount > SESSION_NOTE_MAX_LENGTH) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `Note exceeds maximum length of ${SESSION_NOTE_MAX_LENGTH} characters (got ${charCount})`,
            },
          ],
        };
      }
      try {
        const result = sessions.setSessionNote(sessionId, text, "agent");
        if (!result.updated && result.reason === "user_note_exists") {
          return {
            isError: false,
            content: [
              {
                type: "text",
                text: "Skipped: this session already has a user-authored note, which agents are not allowed to overwrite.",
              },
            ],
            details: { ...result },
          };
        }
        return {
          isError: false,
          content: [
            {
              type: "text",
              text: `Session note updated (${charCount}/${SESSION_NOTE_MAX_LENGTH} chars).`,
            },
          ],
          details: { ...result },
        };
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        return {
          isError: true,
          content: [{ type: "text", text: msg }],
        };
      }
    },
  };
}

export function registerCoreSessionNoteTool(kernel: Kernel): void {
  const existing = kernel.contributions
    .getAll<ToolProvider>(TOOL_EXTENSION_POINT)
    .some((p) => p.id === CORE_SESSION_NOTE_TOOL_PROVIDER_ID);
  if (!existing) {
    kernel.contributions.add(
      TOOL_EXTENSION_POINT,
      createCoreSessionNoteToolProvider(kernel),
      "core",
    );
  }
}
