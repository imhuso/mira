import type { ComposerAttachmentItem } from "../components/composer/ComposerAttachmentStrip.tsx";
import type { ReferencedSessionChip } from "./session-drag.ts";

/** Carries an update across the restart of the window: what it installed and what was unsent. */
const RELAUNCH_KEY = "mira.updateRelaunch";
const COMPOSER_KEY = "mira.updateRelaunchComposer";
/** Older records belong to a restart that never finished. */
const RELAUNCH_MAX_AGE_MS = 2 * 60_000;

export interface ComposerExtras {
  readonly attachments: readonly ComposerAttachmentItem[];
  readonly references: readonly ReferencedSessionChip[];
}

let composerExtras: ComposerExtras = { attachments: [], references: [] };

/** The draft text is stored as it is typed; attachments and references only live in the Composer. */
export function trackComposerExtras(extras: ComposerExtras): void {
  composerExtras = extras;
}

function readJson<T>(key: string): T | null {
  try {
    return JSON.parse(window.localStorage.getItem(key) ?? "null") as T | null;
  } catch {
    return null;
  }
}

export function saveRelaunch(version: string): void {
  try {
    window.localStorage.setItem(RELAUNCH_KEY, JSON.stringify({ version, at: Date.now() }));
    const attachments = composerExtras.attachments
      .filter((item) => item.status === "ready" && item.path)
      // Preview URLs die with the window; the thumbnail is loaded from the path instead.
      .map(({ previewUrl: _previewUrl, ...item }) => item);
    if (attachments.length > 0 || composerExtras.references.length > 0) {
      window.localStorage.setItem(
        COMPOSER_KEY,
        JSON.stringify({ attachments, references: composerExtras.references }),
      );
    }
  } catch {
    // Without storage the restart still works; only the continuity is lost.
  }
}

/** Version this window was restarted for, if it was restarted by an update just now. */
export function readRelaunch(): string | null {
  const record = readJson<{ version?: unknown; at?: unknown }>(RELAUNCH_KEY);
  if (typeof record?.version !== "string" || typeof record.at !== "number") return null;
  return Math.abs(Date.now() - record.at) < RELAUNCH_MAX_AGE_MS ? record.version : null;
}

export function clearRelaunch(): void {
  try {
    window.localStorage.removeItem(RELAUNCH_KEY);
  } catch {
    // Expires by itself.
  }
}

/** Returns what was unsent before the restart, once. */
export function takeComposerExtras(): ComposerExtras | null {
  const extras = readJson<ComposerExtras>(COMPOSER_KEY);
  if (!extras) return null;
  try {
    window.localStorage.removeItem(COMPOSER_KEY);
  } catch {
    return null;
  }
  return extras;
}
