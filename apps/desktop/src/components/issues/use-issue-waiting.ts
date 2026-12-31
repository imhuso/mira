import { useCallback, useEffect, useRef, useState } from "react";
import { useCommandAvailable } from "../../lib/use-command-allowed.ts";
import { issueClient, type IssueWaitingRule } from "../../store/issue-board-store.ts";
import { getCoreClient, useSessionStore } from "../../store/session-store.ts";

export interface IssueWaiting {
  /** `off`: the feature is not available, so nothing is shown and nothing is requested. */
  readonly status: "off" | "loading" | "error" | "ready";
  readonly connected: boolean;
  readonly rules: readonly IssueWaitingRule[];
  readonly error?: unknown;
  readonly reload: () => Promise<void>;
}

/** The newest rule still holding this issue, if any. */
export function activeRuleFor(
  rules: readonly IssueWaitingRule[],
  issueId: string,
): IssueWaitingRule | undefined {
  const tag = `issue:${issueId}`;
  return rules
    .filter((r) => r.status !== "done" && r.status !== "cancelled" && r.tags?.includes(tag))
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
}

/** All waiting rules of one project, loaded with a single request and kept fresh. */
export function useIssueWaiting(cwd: string | undefined, onRuleFinished: () => void): IssueWaiting {
  const canStartWhenReady = useCommandAvailable("issue.startWhenReady");
  const canQuery = useCommandAvailable("issue.waiting");
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const available = Boolean(cwd) && canStartWhenReady && canQuery;

  const [data, setData] = useState<{
    readonly cwd?: string;
    readonly enabled: boolean;
    readonly rules: readonly IssueWaitingRule[];
  } | null>(null);
  const [error, setError] = useState<unknown>(undefined);
  const seq = useRef(0);
  const finishedRef = useRef(onRuleFinished);
  finishedRef.current = onRuleFinished;

  const reload = useCallback(async () => {
    if (!cwd || !available) return;
    const current = ++seq.current;
    try {
      const res = await issueClient.waiting({ cwd });
      if (current !== seq.current) return;
      setData({ cwd, enabled: res.enabled, rules: res.rules });
      setError(undefined);
    } catch (err) {
      if (current === seq.current) setError(err);
    }
  }, [available, cwd]);

  useEffect(() => {
    if (!available || !connected) return;
    void reload();
    return getCoreClient().subscribe<{ action?: string }>("flow.changed", (event) => {
      void reload();
      const action = event.payload?.action;
      if (action === "done" || action === "failed") finishedRef.current();
    });
  }, [available, connected, reload]);

  const loaded = data && data.cwd === cwd ? data : null;
  const status = !available
    ? "off"
    : error !== undefined
      ? "error"
      : !loaded
        ? "loading"
        : loaded.enabled
          ? "ready"
          : "off";
  return {
    status,
    connected,
    rules: status === "off" ? [] : (loaded?.rules ?? []),
    ...(error !== undefined ? { error } : {}),
    reload,
  };
}
