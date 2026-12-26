import type { ThinkingLevel } from "@mira/runtime-api";

export interface ComposerPrefixOptions {
  readonly btwPrefix?: string;
  readonly shellPrefix?: boolean;
  readonly pythonPrefix?: boolean;
}

export type ParsedComposerPrefixCommand =
  | { readonly kind: "btw"; readonly question: string }
  | {
      readonly kind: "shell";
      readonly command: string;
      readonly includeInContext: boolean;
    }
  | {
      readonly kind: "python";
      readonly code: string;
      readonly includeInContext: boolean;
    }
  | { readonly kind: "copy"; readonly target: "code" | "cmd" }
  | {
      readonly kind: "unattended";
      readonly action: "on" | "off" | "status" | "report" | "resume";
      readonly solo: boolean;
      readonly note?: string;
    };

export function parseComposerPrefixCommand(
  rawText: string,
  options?: ComposerPrefixOptions,
): ParsedComposerPrefixCommand | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  const btwPrefix = options?.btwPrefix ?? "?";
  const shellEnabled = options?.shellPrefix !== false;
  const pythonEnabled = options?.pythonPrefix !== false;

  // /btw <question>
  if (/^\/btw(?:\s+|$)/i.test(trimmed)) {
    const question = trimmed.slice(4).trim();
    if (question) {
      return { kind: "btw", question };
    }
  }

  // ? <question> (or custom session.btw.prefix)
  if (btwPrefix && trimmed.startsWith(btwPrefix) && !trimmed.startsWith(`${btwPrefix}${btwPrefix}`)) {
    const rest = trimmed.slice(btwPrefix.length).trim();
    if (rest.length > 0) {
      return { kind: "btw", question: rest };
    }
  }

  // !! <cmd> (local, not injected) or ! <cmd> (injected into context)
  if (shellEnabled) {
    if (trimmed.startsWith("!!")) {
      const command = trimmed.slice(2).trim();
      if (command.length > 0) {
        return { kind: "shell", command, includeInContext: false };
      }
    } else if (trimmed.startsWith("!")) {
      const command = trimmed.slice(1).trim();
      if (command.length > 0) {
        return { kind: "shell", command, includeInContext: true };
      }
    }
  }

  // $$ <code> (local, not injected) or $ <code> (injected into context)
  if (pythonEnabled) {
    if (trimmed.startsWith("$$")) {
      const code = trimmed.slice(2).trim();
      if (code.length > 0) {
        return { kind: "python", code, includeInContext: false };
      }
    } else if (trimmed.startsWith("$")) {
      const code = trimmed.slice(1).trim();
      if (code.length > 0) {
        return { kind: "python", code, includeInContext: true };
      }
    }
  }

  // /copy code | /copy cmd
  const copyMatch = /^\/copy\s+(code|cmd)\s*$/i.exec(trimmed);
  if (copyMatch) {
    const target = copyMatch[1]!.toLowerCase() === "cmd" ? "cmd" : "code";
    return { kind: "copy", target };
  }

  // /unattended on|off|status|report|resume [--solo|solo] [note...]
  const unattMatch = /^\/unattended(?:\s+(on|off|status|report|resume))?(.*)$/i.exec(trimmed);
  if (unattMatch) {
    const actionRaw = (unattMatch[1] ?? "status").toLowerCase();
    const action: "on" | "off" | "status" | "report" | "resume" =
      actionRaw === "on" ||
      actionRaw === "off" ||
      actionRaw === "report" ||
      actionRaw === "resume"
        ? actionRaw
        : "status";
    const rest = (unattMatch[2] ?? "").trim();
    const solo = /(?:^|\s)(?:--solo|solo)(?:\s|$)/i.test(rest);
    const note =
      rest.replace(/(?:^|\s)(?:--solo|solo)(?=\s|$)/gi, "").trim() || undefined;
    return {
      kind: "unattended",
      action,
      solo,
      ...(note ? { note } : {}),
    };
  }

  return null;
}

export interface CopyableMessageLike {
  readonly role: string;
  readonly content?: string;
  readonly text?: string;
  readonly toolCalls?: readonly {
    readonly name: string;
    readonly args?: unknown;
  }[];
}

const SHELL_LANGS = new Set(["bash", "sh", "zsh", "shell", "console"]);

export function extractLastCodeBlock(
  messages: readonly CopyableMessageLike[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    const bodyText = msg?.content ?? msg?.text ?? "";
    if (msg?.role !== "assistant" || !bodyText) continue;
    const matches = [...bodyText.matchAll(/```[^\n]*\n([\s\S]*?)```/g)];
    if (matches.length > 0) {
      const last = matches[matches.length - 1]?.[1]?.trimEnd();
      if (last) return last;
    }
  }
  return null;
}

export function extractLastShellCommand(
  messages: readonly CopyableMessageLike[],
): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== "assistant") continue;
    if (msg.toolCalls && msg.toolCalls.length > 0) {
      for (let j = msg.toolCalls.length - 1; j >= 0; j--) {
        const tc = msg.toolCalls[j];
        if (!tc) continue;
        if (tc.name === "bash" && tc.args && typeof tc.args === "object") {
          const cmd = (tc.args as { command?: unknown }).command;
          if (typeof cmd === "string" && cmd.trim()) {
            return cmd.trim();
          }
        }
      }
    }
    const bodyText = msg.content ?? msg.text ?? "";
    if (bodyText) {
      const matches = [...bodyText.matchAll(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g)];
      for (let j = matches.length - 1; j >= 0; j--) {
        const lang = (matches[j]?.[1] ?? "").toLowerCase();
        const body = (matches[j]?.[2] ?? "").trim();
        if (body && SHELL_LANGS.has(lang)) {
          return body;
        }
      }
    }
  }
  return null;
}

const DEFAULT_EFFORT_ORDER: readonly ThinkingLevel[] = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
];

export function getNextThinkingLevel(
  current: ThinkingLevel | undefined,
  supported?: readonly ThinkingLevel[],
): ThinkingLevel {
  const list =
    supported && supported.length > 0 ? supported : DEFAULT_EFFORT_ORDER;
  const idx = current ? list.indexOf(current) : -1;
  return list[(idx + 1) % list.length]!;
}

export function matchesKeybindingString(
  e: Pick<KeyboardEvent, "key" | "shiftKey" | "ctrlKey" | "altKey" | "metaKey">,
  binding: string,
): boolean {
  const parts = binding
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0) return false;
  const key = parts[parts.length - 1]!;
  const wantShift = parts.includes("shift");
  const wantCtrl = parts.includes("ctrl") || parts.includes("control");
  const wantAlt = parts.includes("alt") || parts.includes("option");
  const wantMeta =
    parts.includes("meta") || parts.includes("cmd") || parts.includes("mod");
  return (
    e.key.toLowerCase() === key &&
    e.shiftKey === wantShift &&
    e.ctrlKey === wantCtrl &&
    e.altKey === wantAlt &&
    e.metaKey === wantMeta
  );
}
