/** Client side of the `git.log` / `git.show` queries (commit history in code review). */
import { getCoreClient } from "../store/session-store.ts";

export const HISTORY_PAGE_SIZE = 30;
/** Largest `limit` accepted by `git.log`. */
export const HISTORY_MAX_LIMIT = 100;

export interface GitCommitInfo {
  readonly hash: string;
  readonly shortHash: string;
  readonly authorName: string;
  /** Author date, ISO 8601. */
  readonly date: string;
  readonly subject: string;
  readonly body: string;
  readonly parents: readonly string[];
}

export interface GitLogResult {
  readonly isRepo: boolean;
  readonly commits: readonly GitCommitInfo[];
  readonly hasMore: boolean;
}

export interface GitCommitFileEntry {
  readonly path: string;
  readonly oldPath?: string;
  readonly status: "modified" | "added" | "deleted" | "renamed";
  readonly additions: number;
  readonly deletions: number;
  readonly binary: boolean;
}

export interface GitShowResult {
  readonly isRepo: boolean;
  readonly commit?: GitCommitInfo;
  readonly files: readonly GitCommitFileEntry[];
  /** Filled only when a path was requested; empty when the diff is over the size limit. */
  readonly patch: string;
}

export function fetchGitLog(cwd: string, limit: number, skip: number): Promise<GitLogResult> {
  return getCoreClient().query<{ cwd: string; limit: number; skip: number }, GitLogResult>({
    name: "git.log",
    params: { cwd, limit, skip },
  });
}

export function fetchGitShow(cwd: string, hash: string, path?: string): Promise<GitShowResult> {
  return getCoreClient().query<{ cwd: string; hash: string; path?: string }, GitShowResult>({
    name: "git.show",
    params: { cwd, hash, ...(path ? { path } : {}) },
  });
}
