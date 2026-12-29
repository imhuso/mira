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

export type StorageRemoveSkipped = Extract<
  StorageRemoveResult,
  { readonly status: "skipped" }
>;

export interface StorageRemoveRecheckInfo {
  /** Measured size in bytes of the target immediately before removal. */
  readonly measuredBytes: number;
  /**
   * Maximum `mtimeMs` observed across the target file or directory tree during measurement
   * (without following symlinks).
   */
  readonly maxMtimeMs?: number;
  /** True when a non-ENOENT error occurred while traversing the tree during measurement. */
  readonly measurementIncomplete?: boolean;
}

export interface StorageRemoveOptions {
  /**
   * Synchronous final safety check invoked inside `StorageFs.remove` after size measurement
   * and immediately before `rm` starts, with no `await` in between (S2).
   * Returning a skipped result keeps the item and reports that reason; throwing keeps
   * the item and reports it as failed.
   */
  readonly recheck?: (
    info: StorageRemoveRecheckInfo,
  ) => StorageRemoveSkipped | undefined;
}

export interface StorageFs {
  size(path: string, signal?: AbortSignal): Promise<number>;
  remove(
    path: string,
    options?: StorageRemoveOptions,
  ): Promise<StorageRemoveResult>;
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
