import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { create } from "zustand";
import { formatUserError } from "../../lib/humanize-error.ts";
import type { HeavyTaskWaitInfo } from "../../lib/heavy-wait.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { useStatusStore } from "../../store/status-store.ts";
import { toast } from "../../store/toast-store.ts";

export interface BashJobSnapshot {
  readonly id: string;
  readonly sessionId: string;
  readonly kind: "job" | "service";
  readonly name?: string;
  readonly command: string;
  readonly cwd: string;
  readonly status: "queued" | "running" | "ready" | "done" | "error" | "killed";
  /** Present while a queued job waits for a heavy-task slot. */
  readonly heavyWait?: HeavyTaskWaitInfo;
  readonly pid?: number;
  readonly exitCode?: number | null;
  readonly startedAt: number;
  readonly endedAt?: number;
  readonly notifyPattern?: string;
  readonly maxDurationMs?: number;
  readonly expiresAt?: number;
  readonly outputTail: string;
}

interface SessionJobsResponse {
  readonly jobs: readonly BashJobSnapshot[];
  readonly maxBackgroundJobMs?: number;
}

export const JOBS_REFRESH_MS = 2000;

export function isActiveJob(job: BashJobSnapshot): boolean {
  return job.status === "queued" || job.status === "running" || job.status === "ready";
}

interface BackgroundJobsState {
  /** Keyed by session so a late response can never surface in another session. */
  readonly bySession: Readonly<Record<string, SessionJobsResponse>>;
  readonly loadingBySession: Readonly<Record<string, boolean>>;
}

/** Shared by the status-line panel and the session header so both stay in sync. */
export const useBackgroundJobsStore = create<BackgroundJobsState>(() => ({
  bySession: {},
  loadingBySession: {},
}));

const inFlight = new Map<string, Promise<void>>();

/** Fetches `session.jobs`; a call made while one is pending joins it instead of overlapping. */
function loadSessionJobs(sessionId: string): Promise<void> {
  const pending = inFlight.get(sessionId);
  if (pending) return pending;
  const setLoading = (loading: boolean) =>
    useBackgroundJobsStore.setState((s) => ({
      loadingBySession: { ...s.loadingBySession, [sessionId]: loading },
    }));
  setLoading(true);
  const request = (async () => {
    try {
      const res = await getCoreClient().query<{ readonly sessionId: string }, SessionJobsResponse>({
        name: "session.jobs",
        params: { sessionId },
      });
      useBackgroundJobsStore.setState((s) => ({
        bySession: { ...s.bySession, [sessionId]: { ...res, jobs: res?.jobs ?? [] } },
      }));
    } catch {
      // Keep the previous snapshot on transient errors.
    } finally {
      inFlight.delete(sessionId);
      setLoading(false);
    }
  })();
  inFlight.set(sessionId, request);
  return request;
}

const EMPTY_JOBS: readonly BashJobSnapshot[] = [];

export function useBackgroundJobs(sessionId: string | null, open: boolean, refreshKey?: string) {
  const { t } = useTranslation();
  const entry = useBackgroundJobsStore((s) => (sessionId ? s.bySession[sessionId] : undefined));
  const loading = useBackgroundJobsStore((s) =>
    sessionId ? Boolean(s.loadingBySession[sessionId]) : false,
  );
  const [killingId, setKillingId] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const jobs = entry?.jobs ?? EMPTY_JOBS;
  const hasRunning = jobs.some(isActiveJob);

  useEffect(() => {
    if (!open || !sessionId) return;
    void loadSessionJobs(sessionId);
  }, [open, sessionId, refreshKey]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    if (!sessionId || !hasRunning) return;
    const tick = setInterval(() => setNow(Date.now()), 1000);
    const poll = setInterval(() => void loadSessionJobs(sessionId), JOBS_REFRESH_MS);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [open, sessionId, hasRunning]);

  const refresh = useCallback(() => {
    if (sessionId) void loadSessionJobs(sessionId);
  }, [sessionId]);

  const stop = async (jobId: string) => {
    if (!sessionId || killingId) return;
    setKillingId(jobId);
    try {
      await getCoreClient().dispatch({
        name: "session.job.kill",
        payload: { sessionId, jobId },
      });
      // A request started before the kill would report the old state.
      await inFlight.get(sessionId);
      await Promise.all([
        loadSessionJobs(sessionId),
        useStatusStore.getState().fetchSnapshot(sessionId),
      ]);
    } catch (err: unknown) {
      toast.error(formatUserError(err, t));
    } finally {
      setKillingId(null);
    }
  };

  return {
    jobs,
    maxBackgroundJobMs: entry?.maxBackgroundJobMs,
    loaded: entry !== undefined,
    loading,
    hasRunning,
    now,
    killingId,
    refresh,
    stop,
  };
}
