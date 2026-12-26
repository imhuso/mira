import type { StorageOverview, StoragePolicy, StorageRun } from "@mira/ui-api";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatUserError } from "../../lib/humanize-error.ts";
import {
  fetchStorageHistory,
  fetchStorageOverview,
  fetchStoragePolicy,
  onStorageEvent,
} from "../../lib/storage-client.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { isActiveRun, mergeRuns } from "./storage-view.ts";

type Part = "overview" | "runs" | "policy";

/** Loads everything the storage page shows and keeps it current from Core events. */
export function useStorage() {
  const { t } = useTranslation();
  const connected = useSessionStore((s) => s.connectionState === "connected");
  const [overview, setOverview] = useState<StorageOverview | null>(null);
  const [runs, setRuns] = useState<readonly StorageRun[] | null>(null);
  const [policy, setPolicy] = useState<StoragePolicy | null>(null);
  const [errors, setErrors] = useState<Readonly<Partial<Record<Part, string>>>>({});
  const runsRef = useRef<readonly StorageRun[]>([]);
  const overviewEvents = useRef(0);

  const attempt = useCallback(
    async (part: Part, load: () => Promise<void>) => {
      try {
        await load();
        setErrors((prev) => ({ ...prev, [part]: undefined }));
      } catch (err) {
        setErrors((prev) => ({ ...prev, [part]: formatUserError(err, t) }));
      }
    },
    [t],
  );

  const loadOverview = useCallback(
    (refresh = false) =>
      attempt("overview", async () => {
        const seen = overviewEvents.current;
        const next = await fetchStorageOverview(refresh);
        // An event that arrived meanwhile is newer than this reply.
        if (seen === overviewEvents.current) setOverview(next);
      }),
    [attempt],
  );

  const addRuns = useCallback((incoming: readonly StorageRun[]) => {
    runsRef.current = mergeRuns(runsRef.current, incoming);
    setRuns(runsRef.current);
  }, []);

  const loadRuns = useCallback(
    () => attempt("runs", async () => addRuns(await fetchStorageHistory())),
    [attempt, addRuns],
  );

  const loadPolicy = useCallback(
    () => attempt("policy", async () => setPolicy(await fetchStoragePolicy())),
    [attempt],
  );

  useEffect(() => {
    if (!connected) return;
    const stop = onStorageEvent({
      overview: (next) => {
        overviewEvents.current += 1;
        setOverview(next);
      },
      run: (run) => {
        const known = runsRef.current.find((item) => item.id === run.id);
        addRuns([run]);
        const justEnded = !isActiveRun(run) && (!known || isActiveRun(known));
        if (justEnded && run.removed > 0) void loadOverview(true);
      },
      configChanged: () => void loadPolicy(),
    });
    void loadOverview();
    void loadRuns();
    void loadPolicy();
    return stop;
  }, [connected, addRuns, loadOverview, loadRuns, loadPolicy]);

  return {
    connected,
    overview,
    runs,
    policy,
    errors,
    loadOverview,
    loadRuns,
    loadPolicy,
    addRuns,
    setPolicy,
  };
}
