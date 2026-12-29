import type { StorageKeepReason, StorageLabel, StorageRun } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { i18n } from "../../i18n/index.ts";
import { pickLocalizedText } from "../../i18n/index.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { formatBytesCompact } from "../perf/perf-format.ts";

const KEEP_REASONS: Readonly<Record<StorageKeepReason, true>> = {
  running: true,
  waiting: true,
  pinned: true,
  undelivered: true,
  open_todos: true,
  has_session: true,
  not_archived: true,
  too_recent: true,
  in_use: true,
  current_version: true,
  previous_version: true,
  pending_upgrade: true,
  dirty: true,
  untracked: true,
  unpushed: true,
  locked: true,
  outside_root: true,
  symlink: true,
  protected: true,
  already_gone: true,
  changed: true,
  unknown: true,
};
export const STORAGE_KEEP_REASONS = Object.keys(KEEP_REASONS) as readonly StorageKeepReason[];

export function storageLabel(label: StorageLabel, language: string): string {
  return pickLocalizedText(label, language);
}

export function storageBytes(bytes: number | null, t: TFunction): string {
  return bytes === null ? t("settings.storage.sizeUnknown") : formatBytesCompact(bytes);
}

/** What a cleanup did in one line. Zero counts are left out. */
export function storageRunSummary(
  result: Pick<StorageRun, "removed" | "skipped" | "failed" | "freedBytes">,
  t: TFunction,
  language: string,
): string {
  const parts = (["removed", "skipped", "failed"] as const)
    .filter((key) => result[key] > 0)
    .map((key) =>
      t(`settings.storage.run.${key}`, {
        count: result[key],
        value: result[key].toLocaleString(language),
      }),
    );
  if (result.freedBytes > 0) {
    parts.unshift(t("settings.storage.run.freed", { size: formatBytesCompact(result.freedBytes) }));
  }
  return parts.length > 0 ? parts.join(" · ") : t("settings.storage.run.nothing");
}

/** Why an item was kept, skipped or not removed. Raw failure text never reaches the page. */
export function storageReason(reason: string, t: TFunction): string {
  return Object.hasOwn(KEEP_REASONS, reason)
    ? t(`settings.storage.reasons.${reason}`)
    : formatUserError(reason, t);
}

/** Text for an id that Core may extend; an id without a translation is shown as it is. */
export function storageIdText(group: "fixedRules" | "counts", id: string, t: TFunction): string {
  const key = `settings.storage.${group}.${id}`;
  return i18n.exists(key) ? t(key) : id;
}

export function isActiveRun(run: StorageRun): boolean {
  return run.state === "running" || run.state === "awaiting_confirmation";
}

function runRank(run: StorageRun): number {
  if (run.state === "awaiting_confirmation") return 0;
  return run.state === "running" ? 1 : 2;
}

/** Replies and events can arrive out of order, so the copy that got further wins. */
export function mergeRuns(
  current: readonly StorageRun[],
  incoming: readonly StorageRun[],
): readonly StorageRun[] {
  const byId = new Map(current.map((run) => [run.id, run]));
  for (const run of incoming) {
    const known = byId.get(run.id);
    const older =
      known &&
      (runRank(known) > runRank(run) ||
        (runRank(known) === runRank(run) && known.processed > run.processed));
    if (!older) byId.set(run.id, run);
  }
  return [...byId.values()].sort((a, b) => b.startedAt - a.startedAt);
}
