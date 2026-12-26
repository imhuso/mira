/**
 * @mira/storage-api — L2 zero-dependency contracts for contributed storage areas.
 */

export const STORAGE_AREA_EXTENSION_POINT = "storage.area";

export interface StorageLabel {
  readonly en: string;
  readonly zh: string;
}

export type StorageKeepReason =
  | "running"
  | "waiting"
  | "pinned"
  | "undelivered"
  | "open_todos"
  | "has_session"
  | "not_archived"
  | "too_recent"
  | "in_use"
  | "current_version"
  | "previous_version"
  | "pending_upgrade"
  | "dirty"
  | "untracked"
  | "unpushed"
  | "locked"
  | "outside_root"
  | "symlink"
  | "protected"
  | "already_gone"
  | "changed"
  | "unknown";

export interface StorageItem {
  readonly id: string;
  readonly label: string;
  readonly bytes: number | null;
  readonly lastUsedAt?: number;
}

export interface StorageKeptItem extends StorageItem {
  readonly reason: StorageKeepReason;
  readonly detail?: string;
}

export type StorageSessionState = "referenced" | "unreferenced" | "unknown";

export interface StorageSessionRef {
  readonly runtimeId: string;
  readonly runtimeSessionId: string;
}

export type StorageRemoveResult =
  | { readonly status: "removed"; readonly freedBytes: number }
  | {
      readonly status: "skipped";
      readonly reason: StorageKeepReason;
      readonly detail?: string;
    };

export interface StorageFs {
  size(path: string, signal?: AbortSignal): Promise<number>;
  remove(path: string): Promise<StorageRemoveResult>;
}

export interface StorageContext {
  readonly now: number;
  readonly olderThanMs: number;
  readonly signal: AbortSignal;
  readonly fs: StorageFs;
  sessionState(ref: StorageSessionRef): StorageSessionState;
}

export interface StorageCategory {
  readonly id: string;
  readonly label: StorageLabel;
  readonly description: StorageLabel;
  readonly content: boolean;
  readonly ageApplies: boolean;
  readonly minAgeMs?: number;
  scan(ctx: StorageContext): Promise<{
    readonly items: readonly StorageItem[];
    readonly kept: readonly StorageKeptItem[];
  }>;
  remove(itemId: string, ctx: StorageContext): Promise<StorageRemoveResult>;
}

export interface StorageArea {
  readonly id: string;
  readonly label: StorageLabel;
  readonly roots: readonly string[];
  usage(ctx: StorageContext): Promise<{ readonly bytes: number }>;
  readonly categories: readonly StorageCategory[];
  sessionBytes?(ref: StorageSessionRef, ctx: StorageContext): Promise<number>;
  releaseSession?(
    ref: StorageSessionRef,
    ctx: StorageContext,
  ): Promise<StorageRemoveResult>;
}
