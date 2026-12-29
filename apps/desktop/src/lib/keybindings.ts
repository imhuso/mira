import type { KeybindingActionId } from "@mira/ui-api";

export const DEFAULT_KEYBINDINGS: Readonly<Record<KeybindingActionId, string>> = {
  newSession: "Mod+N",
  openFolder: "Mod+O",
  commandPalette: "Mod+K",
  shortcutsHelp: "Mod+Shift+/",
  sessionSwitcher: "Mod+P",
  recentSession: "Mod+E",
  quoteSelection: "Mod+J",
  historySearch: "Mod+Shift+H",
  toggleSidebar: "Mod+S",
  toggleInspector: "Mod+\\",
  locateActiveSession: "Mod+G",
  agentHub: "Alt+A",
  openGithubIssues: "Mod+Shift+G",
  modelPicker: "Mod+/",
  cycleEffort: "Shift+Tab",
  cyclePermission: "Mod+Shift+P",
  openSettings: "Mod+,",
  quickStartWork: "Mod+Enter",
  archiveSession: "Mod+Shift+D",
  pinSession: "Alt+Mod+P",
  toggleStreamDetail: "Mod+Shift+E",
};

export const KEYBINDING_ACTION_ORDER: readonly KeybindingActionId[] = [
  "newSession",
  "openFolder",
  "commandPalette",
  "shortcutsHelp",
  "sessionSwitcher",
  "recentSession",
  "historySearch",
  "toggleSidebar",
  "toggleInspector",
  "locateActiveSession",
  "agentHub",
  "openGithubIssues",
  "modelPicker",
  "cycleEffort",
  "cyclePermission",
  "openSettings",
  "quickStartWork",
  "archiveSession",
  "pinSession",
  "toggleStreamDetail",
  "quoteSelection",
];

export function isMacPlatform(): boolean {
  if (typeof navigator === "undefined") return true;
  return /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
}

/** The primary modifier on its own, for hints like "⌘+click". */
export function modKeyLabel(mac = isMacPlatform()): string {
  return mac ? "⌘" : "Ctrl";
}

interface ParsedChord {
  readonly mod: boolean;
  readonly ctrl: boolean;
  readonly alt: boolean;
  readonly shift: boolean;
  readonly key: string;
}

export function parseKeybindingChord(chord: string): ParsedChord | null {
  const parts = chord
    .split("+")
    .map((p) => p.trim())
    .filter((p) => p.length > 0);
  if (parts.length === 0) return null;

  let mod = false;
  let ctrl = false;
  let alt = false;
  let shift = false;
  let key = "";

  for (const part of parts) {
    const low = part.toLowerCase();
    if (low === "mod" || low === "cmd" || low === "command" || low === "meta") {
      mod = true;
    } else if (low === "ctrl" || low === "control") {
      ctrl = true;
    } else if (low === "alt" || low === "opt" || low === "option") {
      alt = true;
    } else if (low === "shift") {
      shift = true;
    } else {
      key = part === "?" ? "/" : part;
    }
  }
  if (!key) return null;
  return { mod, ctrl, alt, shift, key };
}

/** `aria-keyshortcuts` value; `Mod` stands for either Command or Control. */
export function ariaKeyshortcuts(chord: string): string | undefined {
  const parsed = parseKeybindingChord(chord);
  if (!parsed) return undefined;
  const rest = [parsed.alt && "Alt", parsed.shift && "Shift", parsed.key].filter(Boolean);
  const primary = parsed.mod ? ["Meta", "Control"] : parsed.ctrl ? ["Control"] : [""];
  return primary.map((mod) => [mod, ...rest].filter(Boolean).join("+")).join(" ");
}

export function formatKeybindingDisplay(
  chord: string,
  mac = isMacPlatform(),
): string {
  const parsed = parseKeybindingChord(chord);
  if (!parsed) return chord;

  const keyDisplay =
    parsed.key === "Enter"
      ? mac
        ? "↩"
        : "Enter"
      : parsed.key === "Escape"
        ? "Esc"
        : parsed.key === "Tab"
          ? "Tab"
          : parsed.key.length === 1
            ? parsed.key.toUpperCase()
            : parsed.key;

  if (mac) {
    const tokens: string[] = [];
    if (parsed.ctrl) tokens.push("⌃");
    if (parsed.alt) tokens.push("⌥");
    if (parsed.shift) tokens.push("⇧");
    if (parsed.mod) tokens.push("⌘");
    tokens.push(keyDisplay);
    return tokens.join("");
  }

  const tokens: string[] = [];
  if (parsed.mod || parsed.ctrl) tokens.push("Ctrl");
  if (parsed.alt) tokens.push("Alt");
  if (parsed.shift) tokens.push("Shift");
  tokens.push(keyDisplay);
  return tokens.join("+");
}

function normalizeEventKey(e: KeyboardEvent): string | null {
  if (
    e.key === "Meta" ||
    e.key === "Control" ||
    e.key === "Shift" ||
    e.key === "Alt"
  ) {
    return null;
  }
  if (e.key === "Enter") return "Enter";
  if (e.key === "Escape") return "Escape";
  if (e.key === "Tab") return "Tab";
  if (e.key === " ") return "Space";
  if (e.code?.startsWith("Key") && e.code.length === 4) {
    return e.code.slice(3).toUpperCase();
  }
  if (e.code?.startsWith("Digit") && e.code.length === 6) {
    return e.code.slice(5);
  }
  if (e.code === "Backslash") return "\\";
  if (e.code === "Slash" || e.key === "?") return "/";
  if (e.code === "Comma") return ",";
  if (e.code === "Period") return ".";
  if (e.key.length === 1) return e.key.toUpperCase();
  if (/^F\d{1,2}$/i.test(e.key)) return e.key.toUpperCase();
  return null;
}

export function matchesKeybindingEvent(
  e: KeyboardEvent,
  chord: string,
  mac = isMacPlatform(),
): boolean {
  const parsed = parseKeybindingChord(chord);
  if (!parsed) return false;

  if (mac) {
    if (Boolean(parsed.mod) !== Boolean(e.metaKey)) return false;
    if (Boolean(parsed.ctrl) !== Boolean(e.ctrlKey)) return false;
  } else {
    const wantCtrl = parsed.mod || parsed.ctrl;
    const eventCtrl = e.ctrlKey || e.metaKey;
    if (Boolean(wantCtrl) !== Boolean(eventCtrl)) return false;
  }
  if (Boolean(parsed.alt) !== Boolean(e.altKey)) return false;
  if (Boolean(parsed.shift) !== Boolean(e.shiftKey)) return false;

  const eventKey = normalizeEventKey(e);
  if (!eventKey) return false;
  return eventKey.toLowerCase() === parsed.key.toLowerCase();
}

export function recordKeybindingFromEvent(
  e: KeyboardEvent,
  mac = isMacPlatform(),
): string | null {
  const key = normalizeEventKey(e);
  if (!key) return null;
  const hasMod = mac ? e.metaKey : e.ctrlKey || e.metaKey;
  const hasCtrl = mac ? e.ctrlKey : false;
  const hasAlt = e.altKey;
  const allowShiftOnly = e.shiftKey && key === "Tab";
  if (!hasMod && !hasCtrl && !hasAlt && !allowShiftOnly) {
    return null;
  }
  const parts: string[] = [];
  if (hasMod) parts.push("Mod");
  if (hasCtrl) parts.push("Ctrl");
  if (hasAlt) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(key);
  return parts.join("+");
}
