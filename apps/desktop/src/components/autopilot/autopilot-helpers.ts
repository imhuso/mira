import type { TFunction } from "i18next";
import type {
  AutopilotBlockerRefView,
  AutopilotDriverRef,
  AutopilotDriverView,
  AutopilotExcludedCandidateView,
  AutopilotItemView,
  AutopilotProgressView,
} from "../../store/autopilot-store.ts";

/** Shared progress wording: `Goal 2/5` with a target, otherwise delivered and left counts. */
export function formatAutopilotProgress(progress: AutopilotProgressView, t: TFunction): string {
  return progress.target !== undefined
    ? t("autopilot.progress.target", { done: progress.done, total: progress.target })
    : t("autopilot.progress.open", {
        done: progress.done,
        left: progress.running + (progress.awaitingUser ?? 0) + progress.remaining,
      });
}

/** Appends how many items wait for the user, when there are any. */
export function appendAwaitingUser(text: string, awaitingUser: number, t: TFunction): string {
  return awaitingUser > 0
    ? `${text} · ${t("autopilot.progress.waiting", { count: awaitingUser })}`
    : text;
}

const KNOWN_SKIP_REASONS: Record<string, true> = {
  no_items: true,
  overlap: true,
  active_sessions_full: true,
  outside_window: true,
  paused: true,
  quota_exceeded: true,
  budget_exceeded: true,
  claim_conflict: true,
  claim_expired: true,
  claim_bind_failed: true,
  blocked_by_dependencies: true,
  blocking_label: true,
  unauthorized: true,
  pending_review: true,
  already_claimed: true,
  branch_or_pr_exists: true,
  parent_issue: true,
  missing_required_comment: true,
  path_overlap: true,
  not_ready: true,
  skipped: true,
};

function formatBlockerIds(blockers: readonly AutopilotBlockerRefView[]): string {
  return blockers
    .map((blocker) => {
      const key = issueDisplayKey(blocker.id);
      return key.startsWith("#") ? key : `#${key}`;
    })
    .join(", ");
}

/** Human text for a skip reason code; unknown free-text reasons are shown as-is. */
export function skipReasonText(
  reason: string | undefined,
  t: TFunction,
  blockers?: readonly AutopilotBlockerRefView[],
): string {
  if (!reason) return t("autopilot.skip.skipped");
  if (reason === "blocked_by_dependencies" && blockers && blockers.length > 0) {
    return t("autopilot.skip.blocked_by_dependencies_with_ids", {
      blockers: formatBlockerIds(blockers),
    });
  }
  if (Object.hasOwn(KNOWN_SKIP_REASONS, reason)) return t(`autopilot.skip.${reason}`);
  return t("autopilot.skip.other", { reason });
}

/** Display key without the provider or repo prefix (`github:owner/repo#12` → `12`). */
export function issueDisplayKey(issueId: string): string {
  const separator = issueId.indexOf(":");
  const local = separator >= 0 ? issueId.slice(separator + 1) : issueId;
  const hashIdx = local.lastIndexOf("#");
  return hashIdx >= 0 && hashIdx < local.length - 1 ? local.slice(hashIdx + 1) : local;
}

/** Clock time for today, with the date added for any other day. */
export function formatAutopilotStartedAt(
  startedAt: number,
  locale: string,
  now: number = Date.now(),
): string {
  const date = new Date(startedAt);
  const sameDay = date.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(locale, {
    ...(sameDay ? {} : { month: "numeric", day: "numeric" }),
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).format(date);
}

function readDetailBlockers(raw: unknown): AutopilotBlockerRefView[] {
  if (!Array.isArray(raw)) return [];
  const out: AutopilotBlockerRefView[] = [];
  for (const entry of raw) {
    if (typeof entry === "string" && entry.trim()) {
      out.push({ id: entry.trim() });
      continue;
    }
    if (!entry || typeof entry !== "object") continue;
    const obj = entry as { id?: unknown; number?: unknown; title?: unknown };
    const id =
      typeof obj.id === "string" && obj.id.trim()
        ? obj.id.trim()
        : typeof obj.number === "number" && Number.isFinite(obj.number)
          ? String(obj.number)
          : typeof obj.number === "string" && obj.number.trim()
            ? obj.number.trim()
            : "";
    if (!id) continue;
    const title =
      typeof obj.title === "string" && obj.title.trim() ? obj.title.trim() : undefined;
    out.push({ id, ...(title ? { title } : {}) });
  }
  return out;
}

/** Localized secondary detail line for an excluded candidate. */
export function formatExcludedDetail(
  item: Pick<AutopilotExcludedCandidateView, "reason" | "message" | "detail">,
  t: TFunction,
  locale?: string,
): string {
  const detail = item.detail;
  if (item.reason === "claim_expired") {
    const rawHolder = typeof detail?.holder === "string" ? detail.holder.trim() : "";
    const rawSession = typeof detail?.sessionId === "string" ? detail.sessionId.trim() : "";
    const holder = rawHolder || rawSession || t("autopilot.panel.excluded.unknownHolder");
    const rawExpires = typeof detail?.expiresAt === "string" ? detail.expiresAt.trim() : "";
    if (rawExpires) {
      const ms = Date.parse(rawExpires);
      const formatted = Number.isFinite(ms)
        ? new Date(ms).toLocaleString(locale || undefined)
        : rawExpires;
      return t("autopilot.panel.excluded.expiredDetailWithTime", {
        holder,
        expiresAt: formatted,
      });
    }
    return t("autopilot.panel.excluded.expiredDetail", { holder });
  }
  if (item.reason === "blocked_dependency") {
    const blockers = readDetailBlockers(detail?.blockers);
    if (blockers.length > 0) {
      return t("autopilot.panel.excluded.blockedDependencyDetail", {
        blockers: formatBlockerIds(blockers),
      });
    }
  }
  if (item.reason === "blocking_label" && typeof detail?.label === "string") {
    return t("autopilot.panel.excluded.blockingLabelDetail", { label: detail.label });
  }
  return item.message;
}

export function itemDetailLine(item: AutopilotItemView, t: TFunction): string | undefined {
  if (item.state === "skipped") return skipReasonText(item.skipReason, t, item.blockers);
  const parts: string[] = [];
  if (item.model) parts.push(item.model);
  if (item.retries > 0) parts.push(t("autopilot.panel.retried", { count: item.retries }));
  return parts.length > 0 ? parts.join(" · ") : undefined;
}

const BUILTIN_DRIVER_RAW_LABELS: Readonly<Record<string, string>> = {
  external: "外部 AI / 脚本",
  secretary: "Mira 秘书",
  unattended: "Mira 无人值守",
  human: "人工把关",
};

/**
 * Formats an Autopilot driver's display name:
 * - Custom driver labels (e.g. "Antigravity", "Claude Code") are preserved as-is.
 * - Built-in drivers are localized via `autopilot.driver.<id>.label`.
 * - Third-party plugin drivers fall back to their contributed `label`.
 */
export function formatAutopilotDriverLabel(
  driver: Pick<AutopilotDriverRef, "id" | "label">,
  t: TFunction,
): string {
  const builtinRaw = BUILTIN_DRIVER_RAW_LABELS[driver.id];
  if (builtinRaw) {
    const trimmed = driver.label.trim();
    if (trimmed && trimmed !== builtinRaw && trimmed !== driver.id) {
      return trimmed;
    }
    return t(`autopilot.driver.${driver.id}.label`, { defaultValue: driver.label });
  }
  return driver.label || driver.id;
}

export function formatAutopilotDriverDescription(
  driver: Pick<AutopilotDriverView, "id" | "description" | "builtin">,
  t: TFunction,
): string {
  if (driver.builtin && Object.hasOwn(BUILTIN_DRIVER_RAW_LABELS, driver.id)) {
    return t(`autopilot.driver.${driver.id}.description`, {
      defaultValue: driver.description,
    });
  }
  return driver.description;
}

export function buildExternalNextCommand(cwd: string, cursor = 0): string {
  const quotedCwd = `'${cwd.replace(/'/g, "'\\''")}'`;
  return `mira autopilot next --cwd ${quotedCwd} --after ${Math.max(0, Math.floor(cursor))} --actionableOnly --includeMilestones --timeoutMs 0 --json`;
}
