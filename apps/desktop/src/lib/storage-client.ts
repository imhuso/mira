import {
  STORAGE_OVERVIEW_UPDATED_TOPIC,
  STORAGE_RUN_UPDATED_TOPIC,
  type StorageHistoryResult,
  type StorageOverview,
  type StoragePolicy,
  type StoragePolicyRule,
  type StoragePolicyRuleSet,
  type StoragePreview,
  type StorageRun,
} from "@mira/ui-api";
import { getCoreClient } from "../store/session-store.ts";

export type StorageRuleId = keyof StoragePolicyRuleSet;

/** Returns the cached snapshot at once; Core scans in the background and sends an event. */
export function fetchStorageOverview(refresh = false): Promise<StorageOverview> {
  return getCoreClient().query({ name: "storage.overview", params: refresh ? { refresh } : {} });
}

export function previewStorage(
  categories: readonly string[],
  olderThanDays: number,
): Promise<StoragePreview> {
  return getCoreClient().query({ name: "storage.preview", params: { categories, olderThanDays } });
}

/** `confirmPermanent` may only be set by a dialog that warns about the permanent deletion. */
export function cleanStorage(planId: string, confirmPermanent: boolean): Promise<StorageRun> {
  return getCoreClient().dispatch({
    name: "storage.clean",
    payload: { planId, ...(confirmPermanent ? { confirmPermanent } : {}) },
  });
}

export function confirmStorageRun(runId: string): Promise<StorageRun> {
  return getCoreClient().dispatch({ name: "storage.confirm", payload: { runId } });
}

export async function cancelStorageRun(runId: string): Promise<void> {
  await getCoreClient().dispatch({ name: "storage.cancel", payload: { runId } });
}

export async function fetchStorageHistory(): Promise<readonly StorageRun[]> {
  const result = await getCoreClient().query<object, StorageHistoryResult>({
    name: "storage.history",
    params: {},
  });
  return result.runs;
}

export function fetchStoragePolicy(): Promise<StoragePolicy> {
  return getCoreClient().query({ name: "storage.policy.get", params: {} });
}

export async function updateStorageRule(
  rule: StorageRuleId,
  patch: Partial<StoragePolicyRule>,
): Promise<StoragePolicy> {
  await getCoreClient().dispatch({ name: "storage.policy.set", payload: { [rule]: patch } });
  return fetchStoragePolicy();
}

export function onStorageEvent(handlers: {
  readonly overview: (overview: StorageOverview) => void;
  readonly run: (run: StorageRun) => void;
  readonly configChanged: () => void;
}): () => void {
  return getCoreClient().onEvent((event) => {
    if (event.topic === STORAGE_OVERVIEW_UPDATED_TOPIC) {
      handlers.overview(event.payload as StorageOverview);
    } else if (event.topic === STORAGE_RUN_UPDATED_TOPIC) {
      handlers.run(event.payload as StorageRun);
    } else if (event.topic === "config.updated") {
      handlers.configChanged();
    }
  });
}
