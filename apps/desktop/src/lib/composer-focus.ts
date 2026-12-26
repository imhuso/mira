import type { UserAttachment } from "@mira/runtime-api";

// Lets non-Composer code (project entry, new thread, ⌘N) move focus into the input card
// without lifting the textarea ref into a store. View state only, so no Core command.
const listeners = new Set<() => void>();
// A request made before any Composer is mounted is delivered to the next one that subscribes.
let pending = false;

export function onComposerFocusRequest(listener: () => void): () => void {
  listeners.add(listener);
  if (pending) {
    pending = false;
    listener();
  }
  return () => {
    listeners.delete(listener);
  };
}

export function requestComposerFocus(): void {
  if (listeners.size === 0) {
    pending = true;
    return;
  }
  for (const listener of listeners) listener();
}

export interface ComposerDraftPayload {
  readonly text: string;
  readonly attachments?: readonly UserAttachment[];
  /** Append to the current input (keeping its attachments) instead of replacing it. */
  readonly append?: boolean;
}

export interface ComposerDraftOptions {
  /** Append to the current input (keeping its attachments) instead of replacing it. */
  readonly append?: boolean;
}

type ComposerDraftListener = (
  text: string,
  attachments?: readonly UserAttachment[],
  options?: ComposerDraftOptions,
) => void;

const draftListeners = new Set<ComposerDraftListener>();
let pendingDraft: ComposerDraftPayload | null = null;

export function onComposerDraftRequest(listener: ComposerDraftListener): () => void {
  draftListeners.add(listener);
  if (pendingDraft !== null) {
    const next = pendingDraft;
    pendingDraft = null;
    listener(next.text, next.attachments, next.append ? { append: true } : undefined);
  }
  return () => {
    draftListeners.delete(listener);
  };
}

export function requestComposerDraft(
  draft: string,
  attachments?: readonly UserAttachment[],
  options?: ComposerDraftOptions,
): void {
  const payload: ComposerDraftPayload = {
    text: draft,
    ...(attachments && attachments.length > 0 ? { attachments } : {}),
    ...(options?.append ? { append: true } : {}),
  };
  if (draftListeners.size === 0) {
    // Two appends before any Composer mounts must both survive.
    pendingDraft =
      payload.append && pendingDraft
        ? {
            ...pendingDraft,
            text: pendingDraft.text ? `${pendingDraft.text}\n\n${draft}` : draft,
          }
        : payload;
    return;
  }
  for (const listener of draftListeners) {
    listener(draft, attachments, options);
  }
}

const attachPathListeners = new Set<(paths: readonly string[]) => void>();
let pendingAttachPaths: readonly string[] | null = null;

export function onComposerAttachPathsRequest(
  listener: (paths: readonly string[]) => void,
): () => void {
  attachPathListeners.add(listener);
  if (pendingAttachPaths !== null) {
    const next = pendingAttachPaths;
    pendingAttachPaths = null;
    listener(next);
  }
  return () => {
    attachPathListeners.delete(listener);
  };
}

export function requestComposerAttachPaths(paths: readonly string[]): void {
  if (paths.length === 0) return;
  if (attachPathListeners.size === 0) {
    pendingAttachPaths = [...paths];
    return;
  }
  for (const listener of attachPathListeners) {
    listener(paths);
  }
}
