import * as path from "node:path";

export interface SeenLineRange {
  readonly start: number;
  readonly end: number;
}

export interface FileLedgerEntry {
  readonly absPath: string;
  readonly tag: string;
  readonly totalLines: number;
  readonly mtimeMs?: number;
  readonly size?: number;
  readonly seenRanges: readonly SeenLineRange[];
  readonly updatedAt: number;
}

export interface SeenLinesCheckResult {
  readonly ok: boolean;
  readonly unseenRanges: readonly SeenLineRange[];
  readonly staleTag?: {
    readonly seenTag: string;
    readonly currentTag: string;
  };
}

function mergeRanges(ranges: readonly SeenLineRange[]): SeenLineRange[] {
  if (ranges.length === 0) return [];
  const valid = ranges
    .filter(
      (r) =>
        Number.isFinite(r.start) &&
        Number.isFinite(r.end) &&
        r.end >= 1 &&
        r.start <= r.end,
    )
    .map((r) => ({
      start: Math.max(1, Math.floor(r.start)),
      end: Math.floor(r.end),
    }))
    .sort((a, b) => a.start - b.start || a.end - b.end);

  if (valid.length === 0) return [];
  const merged: SeenLineRange[] = [valid[0]!];
  for (let i = 1; i < valid.length; i++) {
    const cur = valid[i]!;
    const last = merged[merged.length - 1]!;
    if (cur.start <= last.end + 1) {
      merged[merged.length - 1] = {
        start: last.start,
        end: Math.max(last.end, cur.end),
      };
    } else {
      merged.push(cur);
    }
  }
  return merged;
}

function coversRange(
  seen: readonly SeenLineRange[],
  start: number,
  end: number,
): boolean {
  if (end < start) return true;
  for (const r of seen) {
    if (r.start <= start && r.end >= end) {
      return true;
    }
  }
  return false;
}

/**
 * Per-session snapshot and seen-lines ledger shared across `read`, `grep`, `edit`, and `write`.
 *
 * - Records `[path#TAG]` snapshots and line ranges seen by `read` or `grep`.
 * - Detects whether an identical unchanged slice is already fresh in session context.
 * - Verifies whether `edit` target lines were previously inspected (`enforceSeenLines`).
 * - Invalidates cached read ranges when Context Shake trims older tool outputs.
 */
export class SessionFileLedger {
  private static readonly MAX_TRACKED_SESSIONS = 256;
  private readonly bySession = new Map<string, Map<string, FileLedgerEntry>>();

  private getSessionMap(sessionId: string): Map<string, FileLedgerEntry> {
    let map = this.bySession.get(sessionId);
    if (map) {
      // Refresh LRU position
      this.bySession.delete(sessionId);
      this.bySession.set(sessionId, map);
      return map;
    }
    if (this.bySession.size >= SessionFileLedger.MAX_TRACKED_SESSIONS) {
      const oldest = this.bySession.keys().next().value;
      if (oldest !== undefined) {
        this.bySession.delete(oldest);
      }
    }
    map = new Map();
    this.bySession.set(sessionId, map);
    return map;
  }

  /**
   * Checks whether `sessionId` has ALREADY read the exact same `tag` covering `[start..end]`.
   * Call BEFORE `recordSeen` when deciding whether a repeat `read` can be elided.
   */
  hasSeenExactSlice(
    sessionId: string | undefined,
    absPath: string,
    tag: string,
    ranges: readonly SeenLineRange[],
  ): boolean {
    if (!sessionId || ranges.length === 0) return false;
    const entry = this.bySession.get(sessionId)?.get(path.resolve(absPath));
    if (!entry || entry.tag !== tag.toUpperCase()) return false;
    return ranges.every((r) =>
      coversRange(entry.seenRanges, Math.max(1, r.start), Math.min(entry.totalLines || r.end, r.end)),
    );
  }

  recordSeen(params: {
    readonly sessionId?: string;
    readonly absPath: string;
    readonly tag: string;
    readonly totalLines: number;
    readonly ranges: readonly SeenLineRange[];
    readonly mtimeMs?: number;
    readonly size?: number;
  }): void {
    if (!params.sessionId) return;
    const key = path.resolve(params.absPath);
    const normTag = params.tag.toUpperCase();
    const map = this.getSessionMap(params.sessionId);
    const prev = map.get(key);

    // If the file's content TAG changed since last seen, reset seenRanges to the newly seen lines
    const combinedRanges =
      prev && prev.tag === normTag
        ? mergeRanges([...prev.seenRanges, ...params.ranges])
        : mergeRanges(params.ranges);

    map.set(key, {
      absPath: key,
      tag: normTag,
      totalLines: params.totalLines,
      ...(params.mtimeMs !== undefined ? { mtimeMs: params.mtimeMs } : {}),
      ...(params.size !== undefined ? { size: params.size } : {}),
      seenRanges: combinedRanges,
      updatedAt: Date.now(),
    });
  }

  recordMutation(params: {
    readonly sessionId?: string;
    readonly absPath: string;
    readonly newTag: string;
    readonly totalLines: number;
    readonly mtimeMs?: number;
    readonly size?: number;
    readonly previousAbsPath?: string;
  }): void {
    if (!params.sessionId) return;
    const map = this.getSessionMap(params.sessionId);
    if (params.previousAbsPath) {
      map.delete(path.resolve(params.previousAbsPath));
    }
    const key = path.resolve(params.absPath);
    // After the model itself writes/edits a file, mark the full file as known under the new TAG
    // so immediate follow-up edits against the newly returned TAG are permitted.
    map.set(key, {
      absPath: key,
      tag: params.newTag.toUpperCase(),
      totalLines: params.totalLines,
      ...(params.mtimeMs !== undefined ? { mtimeMs: params.mtimeMs } : {}),
      ...(params.size !== undefined ? { size: params.size } : {}),
      seenRanges:
        params.totalLines > 0
          ? [{ start: 1, end: params.totalLines }]
          : [],
      updatedAt: Date.now(),
    });
  }

  recordDeletion(sessionId: string | undefined, absPath: string): void {
    if (!sessionId) return;
    this.bySession.get(sessionId)?.delete(path.resolve(absPath));
  }

  getEntry(
    sessionId: string | undefined,
    absPath: string,
  ): FileLedgerEntry | undefined {
    if (!sessionId) return undefined;
    return this.bySession.get(sessionId)?.get(path.resolve(absPath));
  }

  /**
   * Verifies that all target ranges (`[start..end]`, 1-indexed) were previously seen
   * in `sessionId` under `currentTag`.
   */
  checkSeenRanges(
    sessionId: string | undefined,
    absPath: string,
    currentTag: string,
    targetRanges: readonly SeenLineRange[],
  ): SeenLinesCheckResult {
    if (!sessionId || targetRanges.length === 0) {
      return { ok: true, unseenRanges: [] };
    }
    const entry = this.bySession.get(sessionId)?.get(path.resolve(absPath));
    const normTag = currentTag.toUpperCase();
    if (!entry) {
      return {
        ok: false,
        unseenRanges: mergeRanges(targetRanges),
      };
    }
    if (entry.tag !== normTag) {
      return {
        ok: false,
        unseenRanges: mergeRanges(targetRanges),
        staleTag: { seenTag: entry.tag, currentTag: normTag },
      };
    }
    const unseen: SeenLineRange[] = [];
    for (const r of targetRanges) {
      if (r.start < 1 || r.end < r.start) continue;
      if (!coversRange(entry.seenRanges, r.start, r.end)) {
        unseen.push(r);
      }
    }
    return {
      ok: unseen.length === 0,
      unseenRanges: mergeRanges(unseen),
    };
  }

  /**
   * Clears seen-line ranges when context shaking/compaction strips older tool outputs,
   * while keeping no stale assumptions that lines are still visible in context.
   */
  invalidateSession(sessionId: string): void {
    this.bySession.delete(sessionId);
  }

  clear(): void {
    this.bySession.clear();
  }
}

export const defaultSessionFileLedger = new SessionFileLedger();
