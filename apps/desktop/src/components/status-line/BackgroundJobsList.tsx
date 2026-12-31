import { copyText } from "../../lib/clipboard.ts";
import { Check, ChevronRight, Copy, Square } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { formatHeavyWait } from "../../lib/heavy-wait.ts";
import { HeavyWaitDetails } from "../agent-hub/HeavyWaitDetails.tsx";
import { type BashJobSnapshot, isActiveJob } from "./background-jobs.ts";

const MAX_RECENT_JOBS = 10;
const EXPIRY_WARNING_MS = 5 * 60_000;
/** Distance from the bottom still counted as "following the output". */
const FOLLOW_SLACK_PX = 16;

function formatJobDuration(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000));
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  const remSec = sec % 60;
  if (mins < 60) return remSec > 0 ? `${mins}m${remSec}s` : `${mins}m`;
  return `${Math.floor(mins / 60)}h${mins % 60}m`;
}

/** Milliseconds left before Core terminates the job; undefined when no limit applies. */
function remainingMs(
  job: BashJobSnapshot,
  now: number,
  maxBackgroundJobMs: number | undefined,
): number | undefined {
  if (job.kind !== "job" || !isActiveJob(job) || job.status === "queued") return undefined;
  const limit = job.maxDurationMs ?? maxBackgroundJobMs;
  const deadline = job.expiresAt ?? (limit && limit > 0 ? job.startedAt + limit : undefined);
  return deadline === undefined ? undefined : Math.max(0, deadline - now);
}

function CopyButton({ text, label }: { readonly text: string; readonly label: string }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);

  return (
    <IconButton
      small
      label={copied ? t("statusLine.jobsPopover.copied") : label}
      onClick={() => {
        void copyText(text).then(
          () => setCopied(true),
          () => {},
        );
      }}
      className="!size-5 text-[var(--fg-subtle)]"
    >
      {copied ? (
        <Check className="size-3 text-[var(--success)]" strokeWidth={1.5} />
      ) : (
        <Copy className="size-3" strokeWidth={1.5} />
      )}
    </IconButton>
  );
}

export function JobOutput({ output }: { readonly output: string }) {
  const ref = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  const savedTop = useRef(0);

  // Runs on every render: moving a row between groups can reset the native scroll position.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.scrollTop = follow.current ? el.scrollHeight : savedTop.current;
  });

  return (
    <pre
      ref={ref}
      data-testid="job-output"
      // Keyboard users need to be able to scroll the region.
      tabIndex={0}
      onScroll={(e) => {
        const el = e.currentTarget;
        savedTop.current = el.scrollTop;
        follow.current = el.scrollHeight - el.scrollTop - el.clientHeight <= FOLLOW_SLACK_PX;
      }}
      className="max-h-[200px] overflow-y-auto whitespace-pre-wrap break-all rounded-[6px] bg-[var(--control-bg)] px-2 py-1.5 font-mono text-[11px] leading-4 text-[var(--fg-muted)]"
    >
      {output}
    </pre>
  );
}

function DetailHeading({ title, copyText, copyLabel }: {
  readonly title: string;
  readonly copyText?: string;
  readonly copyLabel: string;
}) {
  return (
    <div className="mb-0.5 flex h-5 items-center justify-between gap-2 text-[11px] text-[var(--fg-subtle)]">
      <span>{title}</span>
      {copyText ? <CopyButton text={copyText} label={copyLabel} /> : null}
    </div>
  );
}

function JobDetail({ job, durationMs }: { readonly job: BashJobSnapshot; readonly durationMs: number }) {
  const { t, i18n } = useTranslation();
  const meta: readonly (readonly [string, string])[] = [
    [t("statusLine.jobsPopover.cwd"), job.cwd],
    ...(job.status !== "queued" && job.pid !== undefined && job.pid > 0
      ? [[t("statusLine.jobsPopover.pid"), String(job.pid)] as const]
      : []),
    ...(job.status !== "queued"
      ? [[t("statusLine.jobsPopover.startedAt"), new Date(job.startedAt).toLocaleString(i18n.language)] as const]
      : []),
    [
      job.status === "queued" ? t("statusLine.jobsPopover.waitedFor") : t("statusLine.jobsPopover.duration"),
      formatJobDuration(durationMs),
    ],
    ...(job.notifyPattern
      ? [[t("statusLine.jobsPopover.notify"), job.notifyPattern] as const]
      : []),
  ];

  return (
    <div className="ui-fade-in space-y-2 pt-1 pr-2 pb-2 pl-7">
      {job.status === "queued" && job.heavyWait && <HeavyWaitDetails wait={job.heavyWait} />}
      <div>
        <DetailHeading
          title={t("statusLine.jobsPopover.command")}
          copyText={job.command}
          copyLabel={t("statusLine.jobsPopover.copyCommand")}
        />
        <pre
          data-testid="job-command"
          className="max-h-[120px] overflow-y-auto whitespace-pre-wrap break-all rounded-[6px] bg-[var(--control-bg)] px-2 py-1.5 font-mono text-[11px] leading-4 text-[var(--fg)]"
        >
          {job.command}
        </pre>
      </div>
      <div>
        <DetailHeading
          title={t("statusLine.jobsPopover.output")}
          copyText={job.outputTail}
          copyLabel={t("statusLine.jobsPopover.copyOutput")}
        />
        {job.outputTail ? (
          <JobOutput output={job.outputTail} />
        ) : (
          <div className="text-[11.5px] text-[var(--fg-subtle)]">
            {t("statusLine.jobsPopover.noOutput")}
          </div>
        )}
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-0.5 text-[11px] leading-4">
        {meta.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-[var(--fg-subtle)]">{label}</dt>
            <dd className="break-all font-mono text-[var(--fg-muted)] tabular-nums">{value}</dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

const FINISHED_TONE: Record<"done" | "error" | "killed", StatusTone> = {
  done: "done",
  error: "error",
  killed: "idle",
};

const FINISHED_LABEL_KEY = {
  done: "statusLine.jobsPopover.statusDone",
  error: "statusLine.jobsPopover.statusError",
  killed: "statusLine.jobsPopover.statusKilled",
} as const;

export interface BackgroundJobsListProps {
  readonly jobs: readonly BashJobSnapshot[];
  readonly maxBackgroundJobMs?: number;
  readonly now: number;
  readonly showRecent?: boolean;
  readonly killingId: string | null;
  readonly onStop: (jobId: string) => void;
}

/** Expandable job rows. Key it by session id so expansion never carries across sessions. */
export function BackgroundJobsList({
  jobs,
  maxBackgroundJobMs,
  now,
  showRecent = false,
  killingId,
  onStop,
}: BackgroundJobsListProps) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());

  const active = jobs.filter(isActiveJob);
  const recent = showRecent
    ? jobs
        .filter((job) => !isActiveJob(job))
        .sort((a, b) => (b.endedAt ?? b.startedAt) - (a.endedAt ?? a.startedAt))
        .slice(0, MAX_RECENT_JOBS)
    : [];

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  const renderJob = (job: BashJobSnapshot) => {
    const running = isActiveJob(job);
    const open = expanded.has(job.id);
    const queued = job.status === "queued";
    const since = queued ? (job.heavyWait?.since ?? job.startedAt) : job.startedAt;
    const durationMs = Math.max(0, (running ? now : (job.endedAt ?? job.startedAt)) - since);
    const left = remainingMs(job, now, maxBackgroundJobMs);
    const lastLine = job.outputTail
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean)
      .pop();
    const finished =
      job.status === "done" || job.status === "error" || job.status === "killed"
        ? job.status
        : null;
    const summary = finished
      ? [
          t(FINISHED_LABEL_KEY[finished]),
          job.exitCode !== undefined && job.exitCode !== null
            ? t("statusLine.jobsPopover.exitCode", { code: job.exitCode })
            : null,
        ]
          .filter(Boolean)
          .join(" · ")
      : queued
        ? job.heavyWait
          ? formatHeavyWait(t, job.heavyWait)
          : t("heavyWait.title")
        : lastLine;

    return (
      <div key={job.id} data-testid={`job-row-${job.id}`}>
        <div className="flex items-center gap-2 rounded-[6px] pr-2 transition-colors duration-[120ms] hover:bg-[var(--hover)]">
          <button
            type="button"
            aria-expanded={open}
            onClick={() => toggle(job.id)}
            className="flex min-w-0 flex-1 cursor-pointer items-start gap-1.5 rounded-[6px] py-1.5 pl-1.5 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
          >
            <ChevronRight
              className={cn(
                "mt-0.5 size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[120ms] ease-[var(--ease)]",
                open && "rotate-90",
              )}
              aria-hidden
            />
            <span className="min-w-0 flex-1 space-y-0.5">
              <span className="flex items-center gap-1.5">
                <StatusDot
                  tone={finished ? FINISHED_TONE[finished] : queued ? "idle" : job.status === "ready" ? "ok" : "running"}
                  size="sm"
                />
                <span className="truncate font-mono text-[11.5px] font-medium text-[var(--fg)]">
                  {job.name || job.command}
                </span>
                <span className="shrink-0 text-[10.5px] text-[var(--fg-subtle)]">
                  {job.kind === "service"
                    ? t("statusLine.jobsPopover.kindService")
                    : t("statusLine.jobsPopover.kindJob")}
                </span>
              </span>
              {summary && (
                <span className="block truncate pl-4.5 font-mono text-[10.5px] text-[var(--fg-subtle)]">
                  {summary}
                </span>
              )}
              {left !== undefined && left <= EXPIRY_WARNING_MS && (
                <span className="block pl-4.5 text-[10.5px] text-[var(--warning)]">
                  {t("statusLine.jobsPopover.expiresSoon", {
                    count: Math.max(1, Math.ceil(left / 60_000)),
                  })}
                </span>
              )}
            </span>
          </button>
          <span className="shrink-0 font-mono text-[11px] tabular-nums text-[var(--fg-subtle)]">
            {formatJobDuration(durationMs)}
          </span>
          {running && (
            <IconButton
              small
              label={t("statusLine.jobsPopover.stop")}
              disabled={killingId === job.id}
              onClick={(e) => {
                e.stopPropagation();
                onStop(job.id);
              }}
              className="!size-6 shrink-0 text-[var(--fg-subtle)] hover:text-[var(--danger)]"
            >
              <Square className="size-3 fill-current" strokeWidth={1.5} />
            </IconButton>
          )}
        </div>
        {open && <JobDetail job={job} durationMs={durationMs} />}
      </div>
    );
  };

  // One flat keyed list, so a job that finishes keeps its mounted row.
  return (
    <div>
      {[
        ...active.map(renderJob),
        ...(recent.length > 0
          ? [
              <div
                key="recent-heading"
                className="px-2 pt-2 pb-1 text-[11px] font-medium text-[var(--fg-subtle)]"
              >
                {t("statusLine.jobsPopover.recentTitle")}
              </div>,
            ]
          : []),
        ...recent.map(renderJob),
      ]}
    </div>
  );
}
