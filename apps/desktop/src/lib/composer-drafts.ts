import type { UserAttachment } from "@mira/runtime-api";
import { useCallback, useSyncExternalStore } from "react";
import type {
  ComposerAttachmentItem,
  LineReviewComment,
  QuoteItem,
  ReferencedSessionChip,
} from "./draft-items.ts";
import { readLastActiveSessionId } from "./session-drafts.ts";

/**
 * Everything typed or collected but not yet sent, kept per thread (`session:<id>`)
 * or per not-yet-started thread (`new:<folder>`). Only references are stored,
 * never file contents.
 */
export interface ComposerDraft {
  readonly text: string;
  readonly attachments: readonly ComposerAttachmentItem[];
  readonly references: readonly ReferencedSessionChip[];
  readonly comments: readonly LineReviewComment[];
  readonly quotes: readonly QuoteItem[];
  readonly updatedAt: number;
}

export type DraftListField = "attachments" | "references" | "comments" | "quotes";

const DRAFTS_KEY = ["mira", "composerDrafts", "v1"].join(".");
/** Written by earlier versions right before restarting for an update. */
const LEGACY_EXTRAS_KEY = "mira.updateRelaunchComposer";
const MAX_STORED_DRAFTS = 40;
const MAX_STORED_ITEMS = 50;
const MAX_STORED_LINE_LENGTH = 2000;

const EMPTY: ComposerDraft = {
  text: "",
  attachments: [],
  references: [],
  comments: [],
  quotes: [],
  updatedAt: 0,
};

let drafts = new Map<string, ComposerDraft>();
/** The stored value `drafts` was loaded from or last written as. */
let storedRaw: string | null = null;
/** Threads that were archived or deleted: late writes must not bring their content back. */
const discarded = new Set<string>();
const listeners = new Set<() => void>();
let attachmentSeq = 0;

export function nextAttachmentId(): string {
  return `att-${Date.now().toString(36)}-${++attachmentSeq}`;
}

/** Attachments of a sent or queued message as items the input card can hold again. */
export function toComposerAttachments(
  items: readonly UserAttachment[] | undefined,
): ComposerAttachmentItem[] {
  const restored: ComposerAttachmentItem[] = [];
  for (const att of items ?? []) {
    if (att.type !== "image" || !att.path) continue;
    restored.push({
      id: nextAttachmentId(),
      status: "ready",
      name: att.name ?? att.path.split("/").filter(Boolean).pop() ?? "image",
      path: att.path,
      ...(att.mimeType ? { mimeType: att.mimeType } : {}),
      ...(att.size !== undefined ? { size: att.size } : {}),
    });
  }
  return restored;
}

/** `sessionId` is null while there is no saved thread yet. */
export function draftScopeFor(sessionId: string | null, folder: string): string {
  return sessionId ? `session:${sessionId}` : `new:${folder}`;
}

function getStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : (window.localStorage ?? null);
  } catch {
    return null;
  }
}

function list<T>(value: unknown, valid: (item: T) => boolean): T[] {
  return Array.isArray(value)
    ? value.filter((item) => Boolean(item) && typeof item === "object" && valid(item as T))
    : [];
}

function parseAttachments(value: unknown): ComposerAttachmentItem[] {
  return list<ComposerAttachmentItem>(
    value,
    (item) => typeof item.path === "string" && typeof item.name === "string",
  ).map((item) => ({ ...item, id: nextAttachmentId(), status: "ready" as const }));
}

function parseReferences(value: unknown): ReferencedSessionChip[] {
  return list<ReferencedSessionChip>(
    value,
    (item) => typeof item.sessionId === "string" && typeof item.title === "string",
  );
}

function parse(raw: string | null): Map<string, ComposerDraft> {
  const result = new Map<string, ComposerDraft>();
  try {
    const parsed = JSON.parse(raw ?? "null") as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return result;
    for (const [scope, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.text !== "string") continue;
      result.set(scope, {
        text: entry.text,
        attachments: parseAttachments(entry.attachments),
        references: parseReferences(entry.references),
        comments: list<LineReviewComment>(
          entry.comments,
          (item) => typeof item.id === "string" && typeof item.comment === "string",
        ),
        quotes: list<QuoteItem>(
          entry.quotes,
          (item) => typeof item.id === "string" && typeof item.text === "string",
        ),
        updatedAt: typeof entry.updatedAt === "number" ? entry.updatedAt : 0,
      });
    }
  } catch {
    // A damaged value is treated as no drafts.
  }
  return result;
}

/** Picks up what is stored, unless it is what this window already holds. */
function sync(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(DRAFTS_KEY);
    if (raw === storedRaw) return;
    storedRaw = raw;
    drafts = parse(raw);
    discarded.clear();
  } catch {
    // Keep what is in memory.
  }
}

function toStored(draft: ComposerDraft): object {
  // Preview URLs die with the window; thumbnails are loaded from the path again.
  const attachments = draft.attachments
    .filter((item) => item.path && item.status !== "saving")
    .slice(0, MAX_STORED_ITEMS)
    .map(({ name, path, mimeType, size }) => ({ name, path, mimeType, size }));
  const comments = draft.comments.slice(-MAX_STORED_ITEMS).map((item) => ({
    ...item,
    lineContent: item.lineContent.slice(0, MAX_STORED_LINE_LENGTH),
  }));
  return {
    text: draft.text,
    updatedAt: draft.updatedAt,
    ...(attachments.length > 0 ? { attachments } : {}),
    ...(draft.references.length > 0
      ? { references: draft.references.slice(0, MAX_STORED_ITEMS) }
      : {}),
    ...(comments.length > 0 ? { comments } : {}),
    ...(draft.quotes.length > 0 ? { quotes: draft.quotes.slice(0, MAX_STORED_ITEMS) } : {}),
  };
}

function commit(): void {
  if (drafts.size > MAX_STORED_DRAFTS) {
    drafts = new Map(
      [...drafts].sort((a, b) => b[1].updatedAt - a[1].updatedAt).slice(0, MAX_STORED_DRAFTS),
    );
  }
  const storage = getStorage();
  if (storage) {
    try {
      if (drafts.size === 0) {
        storage.removeItem(DRAFTS_KEY);
      } else {
        const stored = Object.fromEntries([...drafts].map(([k, v]) => [k, toStored(v)]));
        storage.setItem(DRAFTS_KEY, JSON.stringify(stored));
      }
    } catch {
      // Out of space: the drafts still live in this window.
    }
    try {
      storedRaw = storage.getItem(DRAFTS_KEY);
    } catch {
      storedRaw = null;
    }
  }
  for (const listener of listeners) listener();
}

export function readDraft(scope: string): ComposerDraft {
  sync();
  return drafts.get(scope) ?? EMPTY;
}

function write(scope: string, patch: Partial<ComposerDraft>): void {
  const next = { ...readDraft(scope), ...patch, updatedAt: Date.now() };
  if (
    !next.text &&
    next.attachments.length === 0 &&
    next.references.length === 0 &&
    next.comments.length === 0 &&
    next.quotes.length === 0
  ) {
    if (!drafts.delete(scope)) return;
  } else {
    drafts.set(scope, next);
  }
  commit();
}

export function readComposerDraft(scope: string): string {
  return readDraft(scope).text;
}

export function saveComposerDraft(scope: string, text: string): void {
  if (!scope || discarded.has(scope) || readDraft(scope).text === text) return;
  write(scope, { text });
}

type ListUpdate<K extends DraftListField> =
  | ComposerDraft[K]
  | ((prev: ComposerDraft[K]) => ComposerDraft[K]);

export function updateDraft<K extends DraftListField>(
  scope: string,
  field: K,
  update: ListUpdate<K>,
): void {
  if (!scope || discarded.has(scope)) return;
  const prev = readDraft(scope)[field];
  const next = typeof update === "function" ? update(prev) : update;
  if (next === prev || (next.length === 0 && prev.length === 0)) return;
  write(scope, { [field]: next });
}

/** Drops everything unsent for a scope and ignores late writes to it. */
export function discardDraft(scope: string): void {
  sync();
  discarded.add(scope);
  if (drafts.delete(scope)) commit();
}

export function discardSessionDrafts(sessionIds: Iterable<string>): void {
  for (const id of sessionIds) discardDraft(draftScopeFor(id, ""));
}

/** A thread that is in view again (restored from the archive) takes drafts again. */
export function reviveDraft(scope: string): void {
  discarded.delete(scope);
}

/** Moves what an earlier version set aside for an update restart into its thread. */
export function migrateLegacyExtras(fallbackScope: string): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    const raw = storage.getItem(LEGACY_EXTRAS_KEY);
    if (raw === null) return;
    storage.removeItem(LEGACY_EXTRAS_KEY);
    const extras = JSON.parse(raw) as { attachments?: unknown; references?: unknown } | null;
    const last = readLastActiveSessionId();
    const scope = last ? draftScopeFor(last, "") : fallbackScope;
    updateDraft(scope, "attachments", (prev) => [
      ...prev,
      ...parseAttachments(extras?.attachments),
    ]);
    updateDraft(scope, "references", (prev) => [
      ...prev,
      ...parseReferences(extras?.references),
    ]);
  } catch {
    // Nothing usable was set aside.
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * One list of a scope's draft. The setter stays bound to that scope, so work that
 * finishes after a thread switch still lands where it started.
 */
export function useDraftList<K extends DraftListField>(
  scope: string,
  field: K,
): readonly [ComposerDraft[K], (update: ListUpdate<K>) => void] {
  const snapshot = () => readDraft(scope)[field];
  const value = useSyncExternalStore(subscribe, snapshot, snapshot);
  const set = useCallback(
    (update: ListUpdate<K>) => updateDraft(scope, field, update),
    [scope, field],
  );
  return [value, set];
}
