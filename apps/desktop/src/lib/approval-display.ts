import type { ApprovalEffects } from "@mira/ui-api";
import {
  classifyTool,
  extractCompactArgs,
  extractToolEditInfo,
  safeJson,
  shortenWorkspacePath,
  summarizeToolTarget,
  type ClassifiedTool,
  type ExtractedEditInfo,
  type ToolKind,
} from "./tool-display.ts";

export type ApprovalRisk = "normal" | "sensitive" | "high";

export interface ParsedApprovalInfo {
  readonly rawToolName: string;
  readonly classified: ClassifiedTool;
  readonly target: string | null;
  readonly mode?: "review" | "default" | "auto" | "turbo";
  readonly risk: ApprovalRisk;
  readonly bashCommand: string | null;
  readonly editInfo: ExtractedEditInfo | null;
  readonly compactArgs: ReadonlyArray<{ readonly key: string; readonly value: string }>;
  readonly fallbackDetailText: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const HIGH_RISK_SHELL_RE =
  /(?:^|[;&|]\s*)(?:sudo\s+|rm\s+-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)\b|git\s+reset\s+--hard\b|git\s+clean\s+-[a-zA-Z]*f|git\s+push\s+(?:--force|-f)\b|chmod\s+-?R?\s*777\b|mkfs\b|dd\s+if=)|\|\s*(?:ba|z)?sh\b/;

const SENSITIVE_PATH_RE =
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|\.git(?:\/|$)|\.ssh(?:\/|$)|id_rsa|id_ed25519)|^\/(?:etc|var|usr|System|Library)\//;

function extractRawPaths(input: unknown): string[] {
  if (!isRecord(input)) return [];
  const out: string[] = [];
  for (const key of ["path", "file_path", "filePath", "Path", "TargetFile"]) {
    const val = input[key];
    if (typeof val === "string" && val.trim()) {
      out.push(val.trim());
    }
  }
  return out;
}

function isOutsideWorkspace(rawPath: string, cwd?: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("../") || trimmed === "..") return true;
  if (!cwd || cwd === ".") return false;
  const normCwd = cwd.replace(/\/+$/, "");
  if (trimmed.startsWith("/") || trimmed.startsWith("~/")) {
    return trimmed !== normCwd && !trimmed.startsWith(`${normCwd}/`);
  }
  return false;
}

export function assessApprovalRisk(
  kind: ToolKind,
  input: unknown,
  bashCommand: string | null,
  cwd?: string,
): ApprovalRisk {
  if (kind === "delete") {
    return "high";
  }
  if (bashCommand && HIGH_RISK_SHELL_RE.test(bashCommand)) {
    return "high";
  }
  const paths = extractRawPaths(input);
  for (const p of paths) {
    if (SENSITIVE_PATH_RE.test(p) || isOutsideWorkspace(p, cwd)) {
      return "sensitive";
    }
  }
  return "normal";
}

export interface MergeApprovalDetail {
  readonly prNumber: number;
  readonly headSha: string;
  readonly rules: readonly string[];
  readonly htmlUrl?: string;
  readonly summary?: string;
}

export function parseMergeApprovalDetail(detail: unknown): MergeApprovalDetail | null {
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  const rec = detail as Record<string, unknown>;
  if (rec.kind !== "merge-approval") return null;
  if (typeof rec.prNumber !== "number" || typeof rec.headSha !== "string") return null;
  return {
    prNumber: rec.prNumber,
    headSha: rec.headSha,
    rules: Array.isArray(rec.rules)
      ? rec.rules.filter((r): r is string => typeof r === "string" && r.trim() !== "")
      : [],
    ...(typeof rec.htmlUrl === "string" ? { htmlUrl: rec.htmlUrl } : {}),
    ...(typeof rec.summary === "string" && rec.summary.trim()
      ? { summary: rec.summary }
      : {}),
  };
}

export function intentKeyForKind(kind: ToolKind): string {
  switch (kind) {
    case "bash":
      return "approval.intent.bash";
    case "edit":
      return "approval.intent.edit";
    case "write":
      return "approval.intent.write";
    case "delete":
      return "approval.intent.delete";
    case "read":
    case "search":
    case "glob":
      return "approval.intent.read";
    case "web":
      return "approval.intent.web";
    case "subagent":
      return "approval.intent.subagent";
    case "mcp":
      return "approval.intent.mcp";
    default:
      return "approval.intent.other";
  }
}

export interface ApprovalOptions {
  readonly grant: "tool" | "request" | "site";
  /** A session grant covers more than allowing once. */
  readonly session: boolean;
  /** Allowing always saves something a session grant does not. */
  readonly always: boolean;
  /** Denying with a note differs from a plain deny. */
  readonly instruct: boolean;
}

/** Which approval choices have distinct effects for this request. */
export function approvalOptions(detail: unknown): ApprovalOptions {
  const effects: ApprovalEffects = isRecord(detail) ? detail : {};
  const grant = effects.approvalGrant ?? "tool";
  return {
    grant,
    session: grant === "tool",
    always: grant === "site",
    instruct: !effects.approvalNoteDropped,
  };
}

/** The sites a browser approval card asks for; empty for every other request. */
export function approvalSites(detail: unknown): readonly string[] {
  if (!isRecord(detail) || detail.tool !== "browser" || detail.approvalGrant !== "site") return [];
  const list = Array.isArray(detail.origins) ? detail.origins : [detail.origin];
  return list.filter((origin): origin is string => typeof origin === "string");
}

/** The first request still waiting on a site approval. */
export function pendingSiteApproval<
  T extends { readonly status: string; readonly detail: unknown },
>(items: readonly T[] | undefined): T | undefined {
  return items?.find((item) => item.status === "pending" && approvalSites(item.detail).length > 0);
}

/** `detail` without the Core markers, for showing the request itself. */
export function stripApprovalEffects(detail: unknown): unknown {
  if (!isRecord(detail) || !("approvalGrant" in detail || "approvalNoteDropped" in detail)) {
    return detail;
  }
  const { approvalGrant: _grant, approvalNoteDropped: _note, ...rest } = detail;
  return rest;
}

export function parseApprovalInfo(
  action: string,
  requestDetail: unknown,
  cwd?: string,
): ParsedApprovalInfo {
  const detail = stripApprovalEffects(requestDetail);
  let rawToolName = action.trim() || "tool";
  let rawInput: unknown = detail;
  let mode: ParsedApprovalInfo["mode"];
  let unwrappedEnvelope = false;

  if (isRecord(detail)) {
    if (typeof detail.toolName === "string" && detail.toolName.trim()) {
      rawToolName = detail.toolName.trim();
      unwrappedEnvelope = true;
    }
    if ("input" in detail) {
      rawInput = detail.input;
      unwrappedEnvelope = true;
    }
    if (
      detail.mode === "review" ||
      detail.mode === "default" ||
      detail.mode === "auto" ||
      detail.mode === "turbo"
    ) {
      mode = detail.mode;
    }
  }

  const classified = classifyTool(rawToolName);
  const target = summarizeToolTarget(rawToolName, rawInput, cwd);

  let bashCommand: string | null = null;
  if (classified.kind === "bash" && isRecord(rawInput)) {
    for (const k of ["command", "CommandLine", "cmd"]) {
      if (typeof rawInput[k] === "string" && rawInput[k].trim()) {
        bashCommand = rawInput[k].trim();
        break;
      }
    }
  }

  const editInfo = extractToolEditInfo(rawToolName, rawInput);
  const compactArgs = extractCompactArgs(rawToolName, rawInput).map((arg) => ({
    key: arg.key,
    value:
      arg.key === "path" || arg.key === "file_path"
        ? shortenWorkspacePath(arg.value, cwd)
        : arg.value,
  }));

  const risk = assessApprovalRisk(classified.kind, rawInput, bashCommand, cwd);

  let fallbackDetailText: string | null = null;
  if (!bashCommand && !editInfo && compactArgs.length === 0) {
    if (typeof rawInput === "string" && rawInput.trim()) {
      fallbackDetailText = rawInput.trim();
    } else if (rawInput !== undefined && rawInput !== null) {
      // Avoid dumping an empty `{}` envelope
      const json = safeJson(unwrappedEnvelope ? rawInput : detail);
      if (json !== "{}" && json !== "null") {
        fallbackDetailText = json;
      }
    }
  }

  return {
    rawToolName,
    classified,
    target,
    ...(mode ? { mode } : {}),
    risk,
    bashCommand,
    editInfo,
    compactArgs,
    fallbackDetailText,
  };
}

/**
 * Where a decision card renders: `docked` above the composer (owns keyboard shortcuts),
 * `inline` in a list, `sheet` filling a dialog that already provides the frame.
 */
export type DecisionSurface = "docked" | "inline" | "sheet";

export const APPROVAL_BLOCKING_OVERLAY_SELECTOR =
  '[data-blocking-overlay="true"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper], .cm-panel.cm-search';

const UNSENT_DRAFT_SELECTOR = '[data-has-draft="true"]';

/**
 * Whether a field on screen (the composer or a card's reply field) holds unsent text, so Escape
 * does not deny while the user is writing.
 */
export function hasUnsentDraft(): boolean {
  return document.querySelector(UNSENT_DRAFT_SELECTOR) !== null;
}

export type ApprovalShortcutResult =
  | { readonly kind: "allow"; readonly scope: "once" | "session" }
  | { readonly kind: "deny" }
  | { readonly kind: "click-required" }
  | null;

export interface ApprovalShortcutKeyEvent {
  readonly key: string;
  readonly defaultPrevented?: boolean;
  readonly isComposing?: boolean;
  readonly keyCode?: number;
  readonly metaKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly altKey?: boolean;
  readonly shiftKey?: boolean;
}

export interface ApprovalShortcutContext {
  /** Whether a higher-priority overlay (settings, dialog, popover, menu) is open. */
  readonly hasBlockingOverlay?: boolean;
  /** Whether focus is inside an editable field (input/textarea/contenteditable). */
  readonly inEditable?: boolean;
  /** Whether focus is inside the main composer editor. */
  readonly inComposer?: boolean;
  /** Whether focus is inside the main composer and it currently has no draft text or attachments. */
  readonly inEmptyComposer?: boolean;
  /** Whether the composer or the card's reply field holds unsent text, wherever the focus is. */
  readonly hasDraft?: boolean;
  /** Whether this approval may only be allowed by clicking (see `approvalRequiresClick`). */
  readonly clickRequired?: boolean;
  /** Whether focus is on a native interactive control (button/link/select) that owns Enter. */
  readonly inInteractive?: boolean;
}

/**
 * Merges, high-risk operations and approvals reserved for the user (`detail.userOnly`, set by the
 * hard gate in Core) are only allowed by using the button on the card, never by a global shortcut
 * that also fires when the user meant something else.
 */
export function approvalRequiresClick(item: {
  readonly action: string;
  readonly detail: unknown;
}): boolean {
  const { detail } = item;
  if (isRecord(detail) && (detail.kind === "merge-approval" || detail.userOnly === true)) {
    return true;
  }
  return parseApprovalInfo(item.action, item.detail).risk === "high";
}

/**
 * Resolves keyboard shortcuts for the active pending approval card:
 * - Enter -> Approve once (when not typing in a non-empty editor or focusing a button)
 * - Shift+Enter -> Allow for session (same guard)
 * - Esc -> Deny (when nothing is typed and no blocking overlay or other input owns Esc)
 * - Cmd/Ctrl+Enter & Shift+Cmd/Ctrl+Enter -> Approve / Allow session (also works inside composer)
 * - Cmd/Ctrl+Backspace -> Deny (legacy alias when not in editable input)
 *
 * With `clickRequired` the approving chords resolve to `click-required`: callers swallow them, so
 * they neither approve nor fall through to another action such as sending the draft.
 */
export function resolveApprovalShortcut(
  e: ApprovalShortcutKeyEvent,
  ctx: ApprovalShortcutContext = {},
): ApprovalShortcutResult {
  if (e.defaultPrevented || e.isComposing || e.keyCode === 229) return null;
  if (e.altKey) return null;
  if (ctx.hasBlockingOverlay) return null;

  const hasMod = Boolean(e.metaKey || e.ctrlKey);
  const inEditable = Boolean(ctx.inEditable);
  const inComposer = Boolean(ctx.inComposer || ctx.inEmptyComposer);
  const inEmptyComposer = Boolean(ctx.inEmptyComposer);
  const inInteractive = Boolean(ctx.inInteractive);

  if (e.key === "Enter") {
    if (hasMod) {
      if (inEditable && !inComposer) return null;
    } else {
      if (inInteractive) return null;
      if (inEditable && !inEmptyComposer) return null;
    }
    if (ctx.clickRequired) return { kind: "click-required" };
    return { kind: "allow", scope: e.shiftKey ? "session" : "once" };
  }

  if (e.key === "Escape" && !hasMod && !e.shiftKey) {
    if (ctx.hasDraft || (inEditable && !inEmptyComposer)) return null;
    return { kind: "deny" };
  }

  if (e.key === "Backspace" && hasMod && !e.shiftKey) {
    if (inEditable) return null;
    return { kind: "deny" };
  }

  return null;
}
