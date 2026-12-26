import { ChevronLeft, GitCommitHorizontal } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { parseUnifiedDiff } from "../../lib/diff-parser.ts";
import {
  fetchGitLog,
  fetchGitShow,
  HISTORY_MAX_LIMIT,
  HISTORY_PAGE_SIZE,
  type GitCommitFileEntry,
  type GitCommitInfo,
  type GitShowResult,
} from "../../lib/git-history.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useDelayedLoading } from "../../lib/use-ui-motion.ts";
import { DiffViewer } from "../DiffViewer.tsx";
import { formatFullTimestamp, formatRelativeTimestamp } from "../unattended/unattended-helpers.ts";
import { Button } from "../ui/button.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { CodeSkeleton } from "../ui/skeleton.tsx";

export interface CommitHistoryViewProps {
  readonly cwd: string | undefined;
  /** False while the panel is closed or Core is unreachable: nothing is fetched. */
  readonly active: boolean;
  /** Bumped by the panel whenever it refreshes git status. */
  readonly refreshSeq: number;
}

/** Commit history of the current branch: list → commit → file diff. */
export function CommitHistoryView({ cwd, ...props }: CommitHistoryViewProps) {
  const { t } = useTranslation();
  if (!cwd || cwd === ".") return <Notice>{t("gitHistory.notRepo")}</Notice>;
  // Keyed by directory so that responses for a previous project land nowhere.
  return <CommitList key={cwd} cwd={cwd} {...props} />;
}

interface LogState {
  readonly isRepo: boolean;
  readonly commits: readonly GitCommitInfo[];
  readonly hasMore: boolean;
}

function CommitList({
  cwd,
  active,
  refreshSeq,
}: CommitHistoryViewProps & { readonly cwd: string }) {
  const { t, i18n } = useTranslation();
  const [log, setLog] = useState<LogState | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [selected, setSelected] = useState<GitCommitInfo | null>(null);
  const logRef = useRef<LogState | null>(null);
  const busyRef = useRef(false);
  const staleRef = useRef(false);
  const aliveRef = useRef(true);

  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
    };
  }, []);

  // One list request at a time, so paging and refreshing cannot overwrite each other.
  const load = useCallback(
    async (mode: "refresh" | "more"): Promise<void> => {
      if (busyRef.current) {
        if (mode === "refresh") staleRef.current = true;
        return;
      }
      busyRef.current = true;
      if (mode === "more") setLoadingMore(true);
      try {
        const current = logRef.current;
        let next: LogState;
        if (mode === "more" && current) {
          const page = await fetchGitLog(cwd, HISTORY_PAGE_SIZE, current.commits.length);
          // Commits made in the meantime shift the offset and repeat rows.
          const seen = new Set(current.commits.map((c) => c.hash));
          next = {
            isRepo: page.isRepo,
            commits: [...current.commits, ...page.commits.filter((c) => !seen.has(c.hash))],
            hasMore: page.hasMore,
          };
        } else {
          // Reload as many commits as are on screen, so the scroll position stays valid.
          const wanted = Math.max(HISTORY_PAGE_SIZE, current?.commits.length ?? 0);
          const commits: GitCommitInfo[] = [];
          let page;
          do {
            page = await fetchGitLog(
              cwd,
              Math.min(HISTORY_MAX_LIMIT, wanted - commits.length),
              commits.length,
            );
            commits.push(...page.commits);
          } while (page.hasMore && page.commits.length > 0 && commits.length < wanted);
          next = { isRepo: page.isRepo, commits, hasMore: page.hasMore };
        }
        if (!aliveRef.current) return;
        logRef.current = next;
        setLog(next);
        setError(null);
      } catch (err: unknown) {
        if (aliveRef.current) setError(err);
      } finally {
        busyRef.current = false;
        if (mode === "more") setLoadingMore(false);
        if (staleRef.current && aliveRef.current) {
          staleRef.current = false;
          void load("refresh");
        }
      }
    },
    [cwd],
  );

  useEffect(() => {
    if (active) void load("refresh");
  }, [active, refreshSeq, load]);

  const showSkeleton = useDelayedLoading(log === null && error === null, 300, 300);

  let body: ReactNode;
  if (log === null) {
    body = error ? (
      <ErrorNotice error={error} onRetry={() => void load("refresh")} />
    ) : (
      <div className="min-h-0 flex-1">{showSkeleton ? <CodeSkeleton lines={8} /> : null}</div>
    );
  } else if (!log.isRepo) {
    body = <Notice>{t("gitHistory.notRepo")}</Notice>;
  } else if (log.commits.length === 0) {
    body = <Notice>{t("gitHistory.empty")}</Notice>;
  } else {
    body = (
      <div className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {error ? <ErrorNotice inline error={error} onRetry={() => void load("refresh")} /> : null}
        <ul>
          {log.commits.map((commit) => (
            <li key={commit.hash}>
              <button
                type="button"
                data-commit={commit.hash}
                onClick={() => setSelected(commit)}
                className="ui-row flex w-full cursor-pointer flex-col gap-0.5 rounded-[7px] px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
              >
                <span className="w-full truncate text-[12.5px] text-[var(--fg)]">
                  {commit.subject}
                </span>
                <span className="flex w-full items-center gap-2 text-[11px] text-[var(--fg-subtle)]">
                  <span className="shrink-0 font-mono">{commit.shortHash}</span>
                  <span className="min-w-0 truncate">{commit.authorName}</span>
                  <span className="ml-auto shrink-0 tabular-nums">
                    {formatRelativeTimestamp(Date.parse(commit.date), i18n.language)}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
        {log.hasMore && (
          <div className="flex justify-center py-2">
            <Button
              variant="ghost"
              size="sm"
              data-testid="history-load-more"
              disabled={loadingMore}
              onClick={() => void load("more")}
            >
              {loadingMore ? t("gitHistory.loading") : t("gitHistory.loadMore")}
            </Button>
          </div>
        )}
      </div>
    );
  }

  return (
    <Layered
      overlay={
        selected && (
          <CommitDetail
            key={selected.hash}
            cwd={cwd}
            commit={selected}
            onBack={() => setSelected(null)}
          />
        )
      }
    >
      {body}
    </Layered>
  );
}

function CommitDetail({
  cwd,
  commit,
  onBack,
}: {
  readonly cwd: string;
  readonly commit: GitCommitInfo;
  readonly onBack: () => void;
}) {
  const { t, i18n } = useTranslation();
  const { result, error, showSkeleton, retry } = useGitShow(cwd, commit.hash);
  const [file, setFile] = useState<GitCommitFileEntry | null>(null);

  return (
    <Layered
      overlay={
        file && (
          <CommitFileDiff
            key={file.path}
            cwd={cwd}
            hash={commit.hash}
            file={file}
            onBack={() => setFile(null)}
          />
        )
      }
    >
      <BackHeader label={t("gitHistory.backToList")} onBack={onBack}>
        <span className="font-mono">{commit.shortHash}</span>
      </BackHeader>
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="border-b border-[var(--border)] px-3 py-2.5 select-text">
          <div className="text-[13px] font-medium break-words text-[var(--fg)]">
            {commit.subject}
          </div>
          <div className="mt-1 text-[11px] text-[var(--fg-subtle)]">
            {commit.authorName} · {formatFullTimestamp(Date.parse(commit.date), i18n.language)}
          </div>
          {commit.body && (
            <div className="mt-2 text-[12px] break-words whitespace-pre-wrap text-[var(--fg-muted)]">
              {commit.body}
            </div>
          )}
        </div>
        {error ? (
          <ErrorNotice inline error={error} onRetry={retry} />
        ) : !result ? (
          showSkeleton && <CodeSkeleton lines={5} />
        ) : !result.isRepo ? (
          <Notice>{t("gitHistory.notRepo")}</Notice>
        ) : result.files.length === 0 ? (
          <Notice>{t("gitHistory.noFiles")}</Notice>
        ) : (
          <ul className="p-1.5">
            {result.files.map((entry) => (
              <li key={entry.path}>
                <button
                  type="button"
                  data-file={entry.path}
                  onClick={() => setFile(entry)}
                  className="ui-row touch-target flex w-full cursor-pointer items-center gap-2 rounded-[7px] px-2 py-1.5 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                >
                  <FileTypeIcon path={entry.path} className="size-3.5 shrink-0" />
                  <span className="min-w-0 flex-1 font-mono text-[12px] break-all text-[var(--fg)]">
                    {entry.oldPath ? `${entry.oldPath} → ${entry.path}` : entry.path}
                  </span>
                  <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                    {t(`gitHistory.status.${entry.status}`)}
                  </span>
                  {!entry.binary && (
                    <span className="flex shrink-0 gap-1 font-mono text-[11px] tabular-nums">
                      <span className="text-[var(--success)]">+{entry.additions}</span>
                      <span className="text-[var(--danger)]">−{entry.deletions}</span>
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Layered>
  );
}

function CommitFileDiff({
  cwd,
  hash,
  file,
  onBack,
}: {
  readonly cwd: string;
  readonly hash: string;
  readonly file: GitCommitFileEntry;
  readonly onBack: () => void;
}) {
  const { t } = useTranslation();
  const { result, error, showSkeleton, retry } = useGitShow(
    cwd,
    hash,
    file.path,
    !file.binary,
  );
  const diff = result?.patch ? parseUnifiedDiff(result.patch)[0] : undefined;

  // No `cwd` for the viewer: the file on disk is not the version this commit saw.
  if (diff?.hunks?.length) {
    return <DiffViewer filePath={file.path} diff={diff} onBack={onBack} />;
  }
  return (
    <>
      <BackHeader label={t("inspector.backToFiles")} onBack={onBack}>
        <span className="font-mono">{file.path}</span>
      </BackHeader>
      {file.binary ? (
        <Notice>{t("gitHistory.binary")}</Notice>
      ) : error ? (
        <ErrorNotice error={error} onRetry={retry} />
      ) : !result ? (
        <div className="min-h-0 flex-1">{showSkeleton ? <CodeSkeleton lines={8} /> : null}</div>
      ) : !result.isRepo ? (
        <Notice>{t("gitHistory.notRepo")}</Notice>
      ) : (
        <Notice>{t(result.patch ? "gitHistory.noTextChanges" : "gitHistory.tooLarge")}</Notice>
      )}
    </>
  );
}

/** One `git.show` request per mounted component; callers key by commit and file. */
function useGitShow(cwd: string, hash: string, path?: string, enabled = true) {
  const [result, setResult] = useState<GitShowResult | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    setError(null);
    fetchGitShow(cwd, hash, path).then(
      (res) => {
        if (!cancelled) setResult(res);
      },
      (err: unknown) => {
        if (!cancelled) setError(err);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [cwd, hash, path, enabled, attempt]);

  const showSkeleton = useDelayedLoading(enabled && !result && !error, 300, 300);
  return { result, error, showSkeleton, retry: () => setAttempt((n) => n + 1) };
}

/** Keeps the page underneath mounted (and scrolled) while `overlay` covers it. */
function Layered({ overlay, children }: { readonly overlay: ReactNode; readonly children: ReactNode }) {
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col" inert={Boolean(overlay)}>
        {children}
      </div>
      {overlay && (
        <div className="ui-fade-in absolute inset-0 z-10 flex flex-col bg-[var(--bg-sidebar)]">
          {overlay}
        </div>
      )}
    </div>
  );
}

function BackHeader({
  label,
  onBack,
  children,
}: {
  readonly label: string;
  readonly onBack: () => void;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex shrink-0 items-center gap-1 border-b border-[var(--border)] px-2.5 py-1.5">
      <IconButton small className="touch-target" label={label} onClick={onBack}>
        <ChevronLeft strokeWidth={1.5} />
      </IconButton>
      <span className="min-w-0 truncate text-[12px] font-medium text-[var(--fg)]">{children}</span>
    </div>
  );
}

function Notice({ children }: { readonly children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center text-[12.5px] text-[var(--fg-subtle)]">
      <GitCommitHorizontal className="size-5 opacity-65" strokeWidth={1.5} />
      <span>{children}</span>
    </div>
  );
}

function ErrorNotice({
  error,
  onRetry,
  inline = false,
}: {
  readonly error: unknown;
  readonly onRetry: () => void;
  readonly inline?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <div
      role="alert"
      className={
        inline
          ? "flex items-center justify-between gap-2 px-2 py-1.5 text-[12px] text-[var(--danger)]"
          : "flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 py-12 text-center text-[12.5px] text-[var(--danger)]"
      }
    >
      <span className="min-w-0 break-words">{formatUserError(error, t)}</span>
      <Button variant="ghost" size="sm" onClick={onRetry}>
        {t("gitHistory.retry")}
      </Button>
    </div>
  );
}
