import { comparePinnedOrder } from "@mira/ui-api";
import { pathKey } from "../store/projects-store.ts";
import type { ChatMessage, SessionSummary } from "../store/session/types.ts";
import {
  isSessionActivelyRunning,
  isSessionWaitingForUser,
} from "./project-status.ts";

export function getSessionActivityTimestamp(
  session: Pick<SessionSummary, "createdAt" | "lastActiveAt">,
): number {
  return session.lastActiveAt ?? session.createdAt;
}

function compareStableCreated(
  a: Pick<SessionSummary, "createdAt" | "id">,
  b: Pick<SessionSummary, "createdAt" | "id">,
): number {
  if (b.createdAt !== a.createdAt) return b.createdAt - a.createdAt;
  return a.id.localeCompare(b.id);
}

function compareRecentActivity(
  a: Pick<SessionSummary, "createdAt" | "lastActiveAt" | "id">,
  b: Pick<SessionSummary, "createdAt" | "lastActiveAt" | "id">,
): number {
  const aActivity = getSessionActivityTimestamp(a);
  const bActivity = getSessionActivityTimestamp(b);
  if (bActivity !== aActivity) return bActivity - aActivity;
  return compareStableCreated(a, b);
}

/**
 * Sorts sidebar threads:
 * 1. Pinned root threads first, in the global pinned order (`comparePinnedOrder`);
 *    status and activity never move them.
 * 2. Everything else is always automatic (`sortOrder` is ignored) and tiered:
 *    - Tier 0: awaiting user attention (pending approval, input/ask, stalled,
 *      blocked, needs_user, delivery mismatch, or any waiting child subagent),
 *      ordered stably by `createdAt` desc + `id` (never jumps on activity ticks).
 *    - Tier 1: actively running (running, thinking, tool, waiting_agents,
 *      background outcome, or any running child subagent), same stable order so
 *      concurrent running tasks never shuffle as streaming events arrive.
 *    - Tier 2: errored (`status === "error"`) by recent activity desc.
 *    - Tier 3: completed / idle threads by recent activity
 *      (`lastActiveAt ?? createdAt`) desc.
 */
export function sortProjectSessions(
  sessions: readonly SessionSummary[],
  waitingSessionIds: ReadonlySet<string>,
): SessionSummary[] {
  const byId = new Map<string, SessionSummary>();
  for (const s of sessions) {
    byId.set(s.id, s);
  }

  const effectiveWaitingIds = new Set<string>();
  const effectiveRunningIds = new Set<string>();
  const rollupToAncestors = (start: SessionSummary, target: Set<string>) => {
    target.add(start.id);
    let curParentId = start.parentSessionId;
    const visited = new Set<string>([start.id]);
    while (curParentId && !visited.has(curParentId)) {
      visited.add(curParentId);
      target.add(curParentId);
      curParentId = byId.get(curParentId)?.parentSessionId;
    }
  };

  for (const s of sessions) {
    if (isSessionWaitingForUser(s, waitingSessionIds)) {
      // Roll up child subagent waiting state onto ancestor/root sessions so the
      // parent thread surfaces in the sidebar attention zone too.
      rollupToAncestors(s, effectiveWaitingIds);
    }
    if (isSessionActivelyRunning(s)) {
      // Roll up child subagent running state onto ancestor/root sessions so a
      // lead thread waiting on live teammates stays in the in-progress zone.
      rollupToAncestors(s, effectiveRunningIds);
    }
  }

  const sessionTier = (s: SessionSummary): number => {
    if (effectiveWaitingIds.has(s.id)) return 0;
    if (effectiveRunningIds.has(s.id)) return 1;
    if (s.status === "error") return 2;
    return 3;
  };

  return [...sessions].sort((a, b) => {
    const aPinned = Boolean(a.pinned) && !a.parentSessionId;
    const bPinned = Boolean(b.pinned) && !b.parentSessionId;
    if (aPinned !== bPinned) {
      return Number(bPinned) - Number(aPinned);
    }
    if (aPinned) {
      return comparePinnedOrder(a, b);
    }

    const aTier = sessionTier(a);
    const bTier = sessionTier(b);
    if (aTier !== bTier) {
      return aTier - bTier;
    }
    return aTier <= 1 ? compareStableCreated(a, b) : compareRecentActivity(a, b);
  });
}

/** Pinned root threads live in the sidebar's pinned section instead of their project's list. */
export function isPinnedSectionSession(
  s: Pick<SessionSummary, "pinned" | "parentSessionId" | "archived">,
): boolean {
  return Boolean(s.pinned) && !s.parentSessionId && !s.archived;
}

export interface SessionDropAnchor {
  readonly sessionId: string;
  readonly side: "before" | "after";
}

/** What the pointer is over. Rows are named by id so a list update can never shift the target. */
export type SessionDropTarget =
  | { readonly kind: "none" }
  | { readonly kind: "composer" }
  /** `anchor: null`: the section shows no rows (empty or collapsed), so drop on top. */
  | { readonly kind: "pinned"; readonly anchor: SessionDropAnchor | null }
  | { readonly kind: "project"; readonly path: string };

export interface DropSpan {
  readonly top: number;
  readonly bottom: number;
}

export interface DropRect extends DropSpan {
  readonly left: number;
  readonly right: number;
}

/** Height of the floating "drop here to pin" area shown while nothing is pinned. */
export const PIN_DROPZONE_HEIGHT = 34;

const COMPOSER_SLACK = 16;
const LIST_SLACK_Y = 24;
const SECTION_SLACK = 4;

export function resolveSessionDropTarget(input: {
  readonly x: number;
  readonly y: number;
  readonly composer: DropRect | null;
  readonly list: DropRect | null;
  /** The pinned section, or `null` when it is not shown. */
  readonly pinned: (DropSpan & { readonly rows: readonly (DropSpan & { readonly id: string })[] }) | null;
  readonly projects: readonly (DropSpan & { readonly path: string })[];
}): SessionDropTarget {
  const { x, y, composer, list, pinned, projects } = input;
  if (
    composer &&
    x >= composer.left - COMPOSER_SLACK &&
    x <= composer.right + COMPOSER_SLACK &&
    y >= composer.top - COMPOSER_SLACK &&
    y <= composer.bottom + COMPOSER_SLACK
  ) {
    return { kind: "composer" };
  }
  if (
    !list ||
    x < list.left - 8 ||
    x > list.right + 12 ||
    y < list.top - LIST_SLACK_Y ||
    y > list.bottom + LIST_SLACK_Y
  ) {
    return { kind: "none" };
  }
  // Rows scrolled out of the list still have coordinates; only what is visible can be hit.
  const visibleY = Math.min(list.bottom - 1, Math.max(list.top + 1, y));

  if (!pinned) {
    if (visibleY <= list.top + PIN_DROPZONE_HEIGHT) return { kind: "pinned", anchor: null };
  } else if (visibleY >= pinned.top - SECTION_SLACK && visibleY <= pinned.bottom + SECTION_SLACK) {
    const next = pinned.rows.find((row) => visibleY <= (row.top + row.bottom) / 2);
    if (next) return { kind: "pinned", anchor: { sessionId: next.id, side: "before" } };
    const last = pinned.rows[pinned.rows.length - 1];
    return { kind: "pinned", anchor: last ? { sessionId: last.id, side: "after" } : null };
  }

  const project = projects.find(
    (p) => visibleY >= p.top - SECTION_SLACK && visibleY <= p.bottom + SECTION_SLACK,
  );
  return project ? { kind: "project", path: project.path } : { kind: "none" };
}

/** The one answer used for the insertion line, the hint and the actual drop. */
export type SessionDropOutcome =
  | { readonly kind: "none" }
  | { readonly kind: "reference" }
  | { readonly kind: "unsupported-project" }
  | { readonly kind: "unpin"; readonly projectPath: string }
  | {
      readonly kind: "pin" | "reorder";
      /** Every pinned thread in its new order, including ones hidden by a filter. */
      readonly sessionIds: readonly string[];
      readonly anchor: SessionDropAnchor | null;
    };

const NO_DROP: SessionDropOutcome = { kind: "none" };

function sessionProjectPath(s: Pick<SessionSummary, "cwd" | "projectCwd">): string {
  return pathKey(s.projectCwd ?? s.cwd) || ".";
}

/**
 * Resolves what dropping on `target` does against the latest `sessions`.
 * Anything that no longer matches what the user picked up or aimed at (thread
 * gone, archived, pinned elsewhere, anchor gone) resolves to `none`.
 */
export function resolveSessionDropOutcome(input: {
  readonly sessionId: string;
  /** Pin state when the drag started. */
  readonly wasPinned: boolean;
  readonly target: SessionDropTarget;
  readonly sessions: readonly SessionSummary[];
  /** Pinned threads currently listed; hidden ones never count as a visible change. */
  readonly visiblePinnedIds: ReadonlySet<string>;
}): SessionDropOutcome {
  const { sessionId, wasPinned, target, sessions, visiblePinnedIds } = input;
  const dragged = sessions.find((s) => s.id === sessionId);
  if (!dragged || target.kind === "none") return NO_DROP;
  if (target.kind === "composer") return { kind: "reference" };
  if (dragged.archived || dragged.parentSessionId || Boolean(dragged.pinned) !== wasPinned) {
    return NO_DROP;
  }
  if (target.kind === "project") {
    if (target.path !== sessionProjectPath(dragged)) return { kind: "unsupported-project" };
    return wasPinned ? { kind: "unpin", projectPath: target.path } : NO_DROP;
  }

  const { anchor } = target;
  const current = sessions
    .filter(isPinnedSectionSession)
    .sort(comparePinnedOrder)
    .map((s) => s.id);
  const next = current.filter((id) => id !== sessionId);
  if (anchor) {
    const at = next.indexOf(anchor.sessionId);
    if (at === -1) return NO_DROP;
    next.splice(anchor.side === "before" ? at : at + 1, 0, sessionId);
  } else {
    if (wasPinned) return NO_DROP;
    next.unshift(sessionId);
  }
  if (!wasPinned) return { kind: "pin", sessionIds: next, anchor };

  const visibleBefore = current.filter((id) => visiblePinnedIds.has(id));
  const visibleAfter = next.filter((id) => visiblePinnedIds.has(id));
  return visibleAfter.some((id, index) => id !== visibleBefore[index])
    ? { kind: "reorder", sessionIds: next, anchor }
    : NO_DROP;
}

// ---------------------------------------------------------------------------
// View-only drag-to-Composer event bus (no Core command needed)
// ---------------------------------------------------------------------------

export interface ActiveSessionDragPreview {
  readonly sessionId: string;
  readonly title: string;
  readonly hoveringComposer: boolean;
}

export interface ReferencedSessionChip {
  readonly sessionId: string;
  readonly title: string;
}

const dragPreviewListeners = new Set<
  (preview: ActiveSessionDragPreview | null) => void
>();
let currentDragPreview: ActiveSessionDragPreview | null = null;

export function publishSessionDragPreview(
  preview: ActiveSessionDragPreview | null,
): void {
  currentDragPreview = preview;
  for (const listener of dragPreviewListeners) {
    listener(preview);
  }
}

export function subscribeSessionDragPreview(
  listener: (preview: ActiveSessionDragPreview | null) => void,
): () => void {
  dragPreviewListeners.add(listener);
  listener(currentDragPreview);
  return () => {
    dragPreviewListeners.delete(listener);
  };
}

const composerRefListeners = new Set<(ref: ReferencedSessionChip) => void>();

export function requestComposerSessionReference(
  ref: ReferencedSessionChip,
): void {
  for (const listener of composerRefListeners) {
    listener(ref);
  }
}

export function onComposerSessionReferenceRequest(
  listener: (ref: ReferencedSessionChip) => void,
): () => void {
  composerRefListeners.add(listener);
  return () => {
    composerRefListeners.delete(listener);
  };
}

const MAX_REF_MESSAGES = 8;
const MAX_REF_MSG_CHARS = 600;
const MAX_TOTAL_REF_CHARS = 3600;

/**
 * Formats referenced past conversations into a concise, bounded context block
 * prepended to the outgoing prompt so the active agent can continue or build
 * upon those threads.
 */
export function formatReferencedSessionsPrompt(
  userText: string,
  refs: readonly {
    readonly sessionId: string;
    readonly title: string;
    readonly messages: readonly Pick<ChatMessage, "role" | "text">[];
  }[],
): string {
  if (refs.length === 0) {
    return userText;
  }

  let budget = MAX_TOTAL_REF_CHARS;
  const blocks: string[] = [];

  for (const ref of refs) {
    if (budget <= 120) break;
    const recent = ref.messages
      .filter((m) => m.text.trim().length > 0)
      .slice(-MAX_REF_MESSAGES);
    const lines: string[] = [];
    for (const msg of recent) {
      const label = msg.role === "user" ? "User" : "Assistant";
      const snippet = msg.text.trim().slice(0, MAX_REF_MSG_CHARS);
      const line = `${label}: ${snippet}${msg.text.trim().length > MAX_REF_MSG_CHARS ? "…" : ""}`;
      if (line.length > budget) {
        if (lines.length === 0) {
          lines.push(`${line.slice(0, Math.max(80, budget - 1))}…`);
        }
        budget = 0;
        break;
      }
      lines.push(line);
      budget -= line.length + 1;
    }

    const body =
      lines.length > 0
        ? lines.join("\n")
        : "(No prior messages recorded in this session yet.)";
    const safeTitle = ref.title.replace(/"/g, "'");
    blocks.push(
      `<referenced_conversation id="${ref.sessionId}" title="${safeTitle}">\n${body}\n[Full transcript: read("session://${ref.sessionId}")]\n</referenced_conversation>`,
    );
  }

  if (blocks.length === 0) {
    return userText;
  }

  const trimmed = userText.trim();
  return trimmed ? `${blocks.join("\n\n")}\n\n${trimmed}` : blocks.join("\n\n");
}
