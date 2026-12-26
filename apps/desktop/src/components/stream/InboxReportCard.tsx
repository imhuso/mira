import {
  AlertTriangle,
  ArrowUpRight,
  Bell,
  ChevronRight,
  Clock,
  Code2,
  Terminal,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { cn } from "../../lib/cn.ts";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import { ConnectedModelIdentityCard } from "../models/ModelIdentityCard.tsx";
import {
  getLocalizedRoleLabel,
  stripRedundantRolePrefix,
} from "../../lib/role-display.ts";
import {
  classifyReportStatusBucket,
  cleanReportDisplayName,
  extractMergedItemBodies,
  extractReportPreview,
  formatAgentReason,
  formatDurationMs,
  formatShortModel,
  groupInboxReportItems,
  isReportFailureOrInterruptStatus,
  isReportNoticeItem,
  resolveReportItemStatus,
  stripDeliveryEnvelope,
  unwrapStructuredReportBody,
} from "../../lib/inbox-report-format.ts";
import { formatAgentTermination, type AgentModelSwitchView } from "../../lib/agent-reasons.ts";
import { ModelSwitchNote } from "../agent-hub/ModelSwitchNote.tsx";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import type {
  InboxDeliveryItemMeta,
  InboxDeliveryMeta,
  InboxNoticeView,
} from "../../store/session/types.ts";
import { useSessionStore } from "../../store/session-store.ts";
import {
  resolveBatchRoleVisualMeta,
  resolveRoleVisualMeta,
} from "../settings/role-types.ts";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  AgentFollowUpDisclosure,
  AgentRecoveryActions,
} from "./AgentRecoveryActions.tsx";
import { StructuredYieldBody } from "./StructuredYieldBody.tsx";
import { useStreamDisclosureItem, useStreamDisclosureRows } from "./stream-disclosure-context.tsx";

export interface InboxReportCardProps {
  /** Stable id for the expand state, unique within the session. */
  readonly disclosureId: string;
  readonly text: string;
  readonly inboxMeta?: InboxDeliveryMeta;
}

const DEFAULT_VISIBLE_GROUPS = 5;

function ReportSourceIcon({
  kind,
  role,
  roles,
}: {
  readonly kind?: string;
  readonly role?: string;
  readonly roles?: readonly (string | undefined)[];
}) {
  if (kind === "job.finished" || kind === "job.notify") {
    return <Terminal className="size-3.5 shrink-0 text-[var(--tone-bash)]" strokeWidth={1.5} />;
  }
  if (kind === "schedule.result") {
    return <Clock className="size-3.5 shrink-0 text-[var(--fg-muted)]" strokeWidth={1.5} />;
  }
  if (kind === "system.notice") {
    return <Bell className="size-3.5 shrink-0 text-[var(--warning)]" strokeWidth={1.5} />;
  }
  const visual = roles
    ? resolveBatchRoleVisualMeta(roles)
    : resolveRoleVisualMeta(role ?? "");
  const Icon = visual.icon;
  return (
    <Icon
      className="size-3.5 shrink-0"
      style={{ color: visual.toneVar }}
      strokeWidth={1.5}
    />
  );
}

function mapReportStatusTone(status?: string): StatusTone {
  switch (status) {
    case "running":
    case "queued":
      return "running";
    case "reported_early":
    case "waiting_approval":
    case "notice":
    case "stalled":
      return "waiting";
    case "failed":
    case "error":
    case "aborted":
    case "killed":
    case "expired":
      return "error";
    case "idle":
    case "completed":
    case "done":
    case "ok":
      return "ok";
    default:
      return "idle";
  }
}

/**
 * Calm, non-pulsing status indicator for historical report items.
 * System notices use a quiet amber dot instead of an animated waiting beacon
 * or alarming red error icon.
 */
function ReportStatusIndicator({
  status,
  isNotice,
}: {
  readonly status?: string;
  readonly isNotice?: boolean;
}) {
  if (isNotice || status === "notice") {
    return (
      <span
        aria-hidden="true"
        className="inline-flex size-3 shrink-0 items-center justify-center text-[var(--warning)]"
      >
        <svg viewBox="0 0 14 14" className="size-full">
          <circle cx="7" cy="7" r="5.2" fill="currentColor" fillOpacity="0.14" />
          <circle cx="7" cy="7" r="2.7" fill="currentColor" />
        </svg>
      </span>
    );
  }
  return <StatusDot tone={mapReportStatusTone(status)} size="sm" />;
}

function getStatusTextColorClass(status?: string, isNotice?: boolean): string {
  if (isNotice || status === "notice" || status === "stalled" || status === "reported_early") {
    return "text-[var(--warning)]";
  }
  switch (status) {
    case "failed":
    case "error":
    case "aborted":
    case "killed":
    case "expired":
      return "text-[var(--danger)]";
    case "running":
    case "queued":
      return "text-[var(--info)]";
    default:
      return "text-[var(--fg-subtle)]";
  }
}

function formatReportStatus(
  t: (key: string) => string,
  status: string,
  _isZh: boolean,
): string {
  switch (status) {
    case "notice":
      return t("stream.inboxReport.statusNotice");
    case "reported_early":
      return t("agentHub.status.reportedEarly");
    case "stalled":
      return t("agentHub.status.stalled");
    case "running":
      return t("agentHub.status.running");
    case "queued":
      return t("agentHub.status.queued");
    case "waiting_approval":
      return t("agentHub.status.waiting_approval");
    case "idle":
    case "completed":
    case "done":
    case "ok":
      return t("agentHub.status.completed");
    case "aborted":
      return t("agentHub.status.aborted");
    case "expired":
      return t("agentHub.status.expired");
    case "failed":
    case "error":
      return t("agentHub.status.failed");
    case "killed":
      return t("agentHub.status.killed");
    default:
      return status;
  }
}

/** Localized one-line title for a structured system notice; undefined for unknown codes (render raw). */
function noticeTitle(
  i18n: { exists: (key: string) => boolean; t: (key: string, opts: { count: number }) => string },
  notice: InboxNoticeView | undefined,
): string | undefined {
  const key = notice && `stream.inboxReport.notices.${notice.code}`;
  return notice && key && i18n.exists(key) ? i18n.t(key, { count: notice.agents.length }) : undefined;
}

function NoticeAgentList({
  notice,
  rawEnvelope,
}: {
  readonly notice: InboxNoticeView;
  readonly rawEnvelope?: string;
}) {
  const { t } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const [showRaw, setShowRaw] = useState(false);

  return (
    <div className="border-t border-[var(--border)] py-1.5 pr-3 pl-9 text-[12.5px] text-[var(--fg)]">
      {showRaw && rawEnvelope ? (
        <pre className="my-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 font-mono text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
          {rawEnvelope}
        </pre>
      ) : (
        <ul>
          {notice.agents.map((agent) => (
            <li key={agent.id} className="flex h-7 min-w-0 items-center gap-2">
              <span className="max-w-[220px] shrink-0 truncate font-medium">{agent.name}</span>
              {agent.role && (
                <span className="shrink-0 rounded-[5px] bg-[var(--surface)] px-1.5 py-[1px] text-[10.5px] leading-[15px] text-[var(--fg-subtle)]">
                  {getLocalizedRoleLabel(agent.role, t, roleLabels)}
                </span>
              )}
              <span className="min-w-0 flex-1 truncate text-[12px] text-[var(--fg-subtle)]">
                {agent.detail ?? ""}
              </span>
              {agent.state && (
                <span className="shrink-0 text-[11px] text-[var(--fg-subtle)]">
                  {t(`agentHub.status.${agent.state}`)}
                </span>
              )}
            </li>
          ))}
        </ul>
      )}
      {rawEnvelope && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={() => setShowRaw((v) => !v)}
            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <Code2 className="size-3 shrink-0" strokeWidth={1.5} />
            <span>
              {showRaw ? t("stream.inboxReport.hideRaw") : t("stream.inboxReport.showRaw")}
            </span>
          </button>
        </div>
      )}
    </div>
  );
}

function isPreviewRedundant(preview: string, statusLabel?: string): boolean {
  if (!preview) return true;
  if (!statusLabel) return false;
  return preview.trim().toLowerCase() === statusLabel.trim().toLowerCase();
}

function ReportBodyContent({
  rawBody,
  rawEnvelope,
  model,
  durationText,
  truncated,
  childSessionId,
  modelSwitch,
  onOpenSession,
}: {
  readonly rawBody: string;
  readonly rawEnvelope?: string;
  readonly model?: string;
  readonly durationText?: string;
  readonly truncated?: boolean;
  readonly childSessionId?: string;
  readonly modelSwitch?: AgentModelSwitchView;
  readonly onOpenSession?: (sessionId: string) => void;
}) {
  const { t } = useTranslation();
  const [showRaw, setShowRaw] = useState(false);

  const parsed = unwrapStructuredReportBody(rawBody);
  const hasBodyContent =
    parsed.kind === "structured"
      ? Boolean(parsed.primaryText || parsed.fields.length > 0 || parsed.extraMarkdown)
      : Boolean(parsed.content.trim());
  const shortModel = formatShortModel(model);
  const hasFooter = Boolean(
    shortModel || durationText || truncated || rawEnvelope || (childSessionId && onOpenSession),
  );

  return (
    <div className="border-t border-[var(--border)] py-2 pr-3 pl-9 text-[12.5px] leading-relaxed text-[var(--fg)]">
      {showRaw && rawEnvelope ? (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 font-mono text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
          {rawEnvelope}
        </pre>
      ) : hasBodyContent ? (
        <StructuredYieldBody parsed={parsed} />
      ) : (
        <p className="text-[12px] text-[var(--fg-subtle)]">
          {t("stream.inboxReport.emptyBody")}
        </p>
      )}

      {modelSwitch && <ModelSwitchNote modelSwitch={modelSwitch} className="mt-2" />}

      {hasFooter && (
        <div
          className={cn(
            "flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--fg-subtle)]",
            "mt-1.5",
          )}
        >
          <div className="flex flex-wrap items-center gap-2.5">
            {shortModel && (
              <Tooltip
                rich
                touchPopover
                contentClassName="px-2.5 py-2"
                content={<ConnectedModelIdentityCard model={model ?? shortModel} />}
                side="top"
              >
                <ModelIdentityLabel
                  model={model ?? shortModel}
                  iconSize={12}
                  hideVendor
                  mono
                  className="min-w-0"
                  nameClassName="truncate"
                  vendorClassName="max-w-[80px] truncate"
                />
              </Tooltip>
            )}
            {durationText && (
              <span className="inline-flex items-center gap-1 font-mono tabular-nums">
                <Clock className="size-3 shrink-0 opacity-75" strokeWidth={1.5} />
                <span>{durationText}</span>
              </span>
            )}
            {truncated && (
              <span>
                {t("stream.inboxReport.truncatedHint")}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {rawEnvelope && (
              <button
                type="button"
                onClick={() => setShowRaw((v) => !v)}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <Code2 className="size-3 shrink-0" strokeWidth={1.5} />
                <span>
                  {showRaw
                    ? t("stream.inboxReport.hideRaw")
                    : t("stream.inboxReport.showRaw")}
                </span>
              </button>
            )}
            {childSessionId && onOpenSession && (
              <button
                type="button"
                onClick={() => onOpenSession(childSessionId)}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <span>
                  {t("stream.inboxReport.openSource")}
                </span>
                <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.5} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

function SecondaryReportList({
  items,
  liveAgentStatus,
  allNotices,
}: {
  readonly items: readonly InboxDeliveryItemMeta[];
  readonly liveAgentStatus?: string;
  readonly allNotices: boolean;
}) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const [expandedSubId, setExpandedSubId] = useState<string | null>(null);

  if (items.length === 0) return null;

  return (
    <div className="border-t border-[var(--border)] bg-[color-mix(in_srgb,var(--surface)_45%,transparent)] py-2 pr-3 pl-3">
      <div className="mb-1.5 pl-6 text-[11px] font-medium text-[var(--fg-subtle)]">
        {allNotices
          ? t("stream.inboxReport.relatedNotices", { count: items.length })
          : t("stream.inboxReport.relatedReports", { count: items.length })}
      </div>
      <div className="divide-y divide-[var(--border)]">
        {items.map((sub) => {
          const notice = isReportNoticeItem(sub);
          const status = resolveReportItemStatus(sub, liveAgentStatus);
          const statusLabel = status ? formatReportStatus(t, status, isZh) : undefined;
          const preview = extractReportPreview(sub, "", isZh);
          const rawBody = (sub.body ?? sub.summary ?? "").trim();
          const parsedSub = unwrapStructuredReportBody(rawBody);
          const hasExpandableDetail =
            parsedSub.kind === "structured"
              ? parsedSub.fields.length > 0 || Boolean(parsedSub.extraMarkdown)
              : parsedSub.content.includes("\n") || (!notice && parsedSub.content.length > 140);
          const isOpen = expandedSubId === sub.id;

          return (
            <div key={sub.id} className="py-1.5 first:pt-0.5 last:pb-0.5">
              <div className="flex items-center gap-2 text-[12px]">
                <span className="inline-flex w-4 shrink-0 items-center justify-center">
                  <ReportStatusIndicator status={status} isNotice={notice} />
                </span>
                {hasExpandableDetail ? (
                  <button
                    type="button"
                    onClick={() => setExpandedSubId((prev) => (prev === sub.id ? null : sub.id))}
                    aria-expanded={isOpen}
                    className="flex min-w-0 flex-1 cursor-pointer items-center gap-1.5 text-left text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                  >
                    <span className="min-w-0 flex-1 truncate">
                      {preview || statusLabel || sub.title}
                    </span>
                    <ChevronRight
                      className={cn(
                        "size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                        isOpen && "rotate-90",
                      )}
                      strokeWidth={1.5}
                    />
                  </button>
                ) : (
                  <span className="min-w-0 flex-1 truncate text-[var(--fg-muted)]">
                    {preview || statusLabel || sub.title}
                  </span>
                )}
                {statusLabel && (
                  <span
                    className={cn(
                      "w-[46px] shrink-0 text-right text-[10.5px] font-medium",
                      getStatusTextColorClass(status, notice),
                    )}
                  >
                    {statusLabel}
                  </span>
                )}
              </div>
              {hasExpandableDetail && (
                <div
                  className="ui-disclosure"
                  data-open={isOpen ? "true" : "false"}
                  inert={!isOpen || undefined}
                >
                  <div className="ui-disclosure-inner">
                    <div className="mt-1.5 pl-6 text-[12px] text-[var(--fg-muted)]">
                      <StructuredYieldBody parsed={parsedSub} />
                    </div>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

export const InboxReportCard = memo(function InboxReportCard({
  disclosureId,
  text,
  inboxMeta,
}: InboxReportCardProps) {
  const { t, i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");
  const groupRows = useStreamDisclosureRows(`inbox-group:${disclosureId}:`);
  const [showAllGroups, setShowAllGroups] = useState(false);
  const [followUpKey, setFollowUpKey] = useState<string | null>(null);
  const selectSession = useSessionStore((s) => s.selectSession);
  const activeSessionId = useSessionStore((s) => s.activeSessionId);
  const roleLabels = useAgentHubStore((s) => s.roleLabels);

  const rawItems = inboxMeta?.items ?? [];
  const mergedCount = inboxMeta?.mergedCount ?? rawItems.length;

  // Subscribe only to agents referenced by this report so unrelated sessions don't re-render historical cards.
  const referencedAgentIds = useMemo(() => {
    const ids = new Set<string>();
    for (const item of rawItems) {
      if (item.agentId) ids.add(item.agentId);
      if (item.kind.startsWith("agent.") && item.sourceId) ids.add(item.sourceId);
    }
    return [...ids];
  }, [rawItems]);
  const referencedAgents = useAgentHubStore(
    useShallow((s) => referencedAgentIds.map((id) => s.agentById[id])),
  );
  const agentById = useMemo(() => {
    const map: Record<string, (typeof referencedAgents)[number]> = {};
    for (let i = 0; i < referencedAgentIds.length; i++) {
      const rec = referencedAgents[i];
      if (rec) map[referencedAgentIds[i]!] = rec;
    }
    return map;
  }, [referencedAgentIds, referencedAgents]);

  const items = useMemo(() => {
    if (rawItems.length <= 1) return rawItems;
    const needsFallback = rawItems.some((item) => !item.body);
    if (!needsFallback) return rawItems;
    const fallbackBodies = extractMergedItemBodies(text);
    if (fallbackBodies.size === 0) return rawItems;
    return rawItems.map((item, idx) => {
      if (item.body) return item;
      const fallbackBody = fallbackBodies.get(idx);
      return fallbackBody ? { ...item, body: fallbackBody } : item;
    });
  }, [rawItems, text]);

  const grouped = useMemo(() => (items.length > 1 ? groupInboxReportItems(items) : []), [items]);

  const summaryCounts = useMemo(() => {
    let completed = 0;
    let notice = 0;
    let error = 0;
    let running = 0;
    for (const item of items) {
      const liveAgent = item.agentId ? agentById[item.agentId] : undefined;
      const eff = resolveReportItemStatus(item, liveAgent?.status, liveAgent);
      const bucket = classifyReportStatusBucket(item, eff);
      if (bucket === "completed") completed++;
      else if (bucket === "notice") notice++;
      else if (bucket === "error") error++;
      else if (bucket === "running") running++;
    }
    return { completed, notice, error, running };
  }, [items, agentById]);

  // A merged card holds the recovery actions of failed members, so it stays open for them.
  const hasFailedMember =
    items.length > 1 &&
    items.some((item) => {
      const liveAgent = item.agentId ? agentById[item.agentId] : undefined;
      return (
        !isReportNoticeItem(item) &&
        isReportFailureOrInterruptStatus(
          resolveReportItemStatus(item, liveAgent?.status, liveAgent),
        )
      );
    });
  const { open: expanded, toggle: toggleExpanded } = useStreamDisclosureItem(
    `inbox:${disclosureId}`,
    hasFailedMember ? true : undefined,
  );

  const resolveChildSessionId = (item?: InboxDeliveryItemMeta): string | undefined => {
    if (!item) return undefined;
    if (item.childSessionId) return item.childSessionId;
    const aid = item.agentId ?? (item.kind.startsWith("agent.") ? item.sourceId : undefined);
    return aid ? agentById[aid]?.childSessionId : undefined;
  };

  // Multi-item merged inbox delivery: group by member/source with clean summary header
  if (mergedCount > 1 && items.length > 1) {
    const headerKind = items.some((i) => i.kind.startsWith("agent."))
      ? "agent.result"
      : items[0]?.kind;
    const mergedRoles = items.map(
      (i) => i.role ?? (i.agentId ? agentById[i.agentId]?.role : undefined),
    );
    const hasHiddenGroups = !showAllGroups && grouped.length > DEFAULT_VISIBLE_GROUPS + 1;
    const visibleGroups = hasHiddenGroups ? grouped.slice(0, DEFAULT_VISIBLE_GROUPS) : grouped;
    const hiddenGroupCount = grouped.length - visibleGroups.length;
    const hasAnyRole = visibleGroups.some((g) => {
      const live = g.primary.agentId ? agentById[g.primary.agentId] : undefined;
      const role = g.primary.role ?? live?.role;
      if (!role) return false;
      const label = getLocalizedRoleLabel(role, t, roleLabels);
      const name = cleanReportDisplayName(
        g.primary.title,
        g.primary.name ?? live?.name,
        g.primary.role ?? live?.role,
      );
      return label.toLowerCase() !== name.toLowerCase();
    });
    const hasAnyChildSession = visibleGroups.some(
      (g) =>
        Boolean(resolveChildSessionId(g.primary)) ||
        g.secondaryItems.some((sub) => Boolean(resolveChildSessionId(sub))),
    );

    return (
      <div
        data-testid="inbox-report-card"
        className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] transition-colors duration-[120ms]"
      >
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className={cn(
            "flex h-9 w-full cursor-pointer items-center justify-between gap-2 px-3 text-left text-[12px] transition-colors duration-[120ms] hover:bg-[var(--hover)]",
            expanded && "border-b border-[var(--border)]",
          )}
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="inline-flex w-4 shrink-0 items-center justify-center">
              <ReportSourceIcon kind={headerKind} roles={mergedRoles} />
            </span>
            <span className="font-medium tracking-[-0.01em] text-[var(--fg)]">
              {t("stream.inboxReport.mergedTitle", { count: mergedCount })}
            </span>
            {grouped.length < items.length && grouped.length > 1 && (
              <span className="text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
                ·{" "}
                {t("stream.inboxReport.memberCount", { count: grouped.length })}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2.5 text-[11px] tabular-nums">
            {summaryCounts.completed > 0 && (
              <span className="inline-flex items-center gap-1 text-[var(--fg-subtle)]">
                <span className="size-1.5 rounded-full bg-[var(--success)]" />
                <span>
                  {summaryCounts.completed}{" "}
                  {t("stream.inboxReport.summaryCompleted")}
                </span>
              </span>
            )}
            {summaryCounts.notice > 0 && (
              <span className="inline-flex items-center gap-1 text-[var(--fg-subtle)]">
                <span className="size-1.5 rounded-full bg-[var(--warning)]" />
                <span>
                  {summaryCounts.notice}{" "}
                  {t("stream.inboxReport.summaryNotice")}
                </span>
              </span>
            )}
            {summaryCounts.error > 0 && (
              <span className="inline-flex items-center gap-1 text-[var(--danger)]">
                <span className="size-1.5 rounded-full bg-[var(--danger)]" />
                <span>
                  {summaryCounts.error}{" "}
                  {t("stream.inboxReport.summaryError")}
                </span>
              </span>
            )}
            {summaryCounts.running > 0 && (
              <span className="inline-flex items-center gap-1 text-[var(--info)]">
                <span className="size-1.5 rounded-full bg-[var(--info)]" />
                <span>
                  {summaryCounts.running}{" "}
                  {t("stream.inboxReport.summaryRunning")}
                </span>
              </span>
            )}
            <ChevronRight
              className={cn(
                "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
                expanded && "rotate-90",
              )}
              strokeWidth={1.5}
            />
          </div>
        </button>

        <div
          className="ui-disclosure"
          data-open={expanded ? "true" : "false"}
          inert={!expanded || undefined}
        >
          <div className="ui-disclosure-inner">
            <div
              className={cn(
                "grid gap-x-2 divide-y divide-[var(--border)]",
                hasAnyRole
                  ? "grid-cols-[4px_16px_minmax(0,max-content)_minmax(0,max-content)_minmax(0,1fr)_auto_4px]"
                  : "grid-cols-[4px_16px_minmax(0,max-content)_minmax(0,1fr)_auto_4px]",
              )}
            >
              {visibleGroups.map((group) => {
                const item = group.primary;
                const targetAgentId =
                  item.agentId ??
                  (item.kind.startsWith("agent.") ? item.sourceId : undefined);
                const liveAgent = targetAgentId ? agentById[targetAgentId] : undefined;
                const displayName = cleanReportDisplayName(
                  item.title,
                  item.name ?? liveAgent?.name,
                  item.role ?? liveAgent?.role,
                );
                const role = item.role ?? liveAgent?.role;
                const roleLabel = role ? getLocalizedRoleLabel(role, t, roleLabels) : undefined;
                const showRoleBadge = Boolean(
                  roleLabel && roleLabel.toLowerCase() !== displayName.toLowerCase(),
                );
                const rowTitle =
                  showRoleBadge && roleLabel
                    ? stripRedundantRolePrefix(displayName, roleLabel)
                    : displayName;
                const notice = isReportNoticeItem(item);
                const status = resolveReportItemStatus(item, liveAgent?.status, liveAgent);
                const statusLabel = status ? formatReportStatus(t, status, isZh) : undefined;
                const isFailureRow = !notice && isReportFailureOrInterruptStatus(status);
                const durationText = formatDurationMs(item.durationMs);
                const childSessionId =
                  resolveChildSessionId(item) ??
                  group.secondaryItems.map(resolveChildSessionId).find(Boolean);
                const rawPreview = extractReportPreview(item, "", isZh);
                const terminationText = isFailureRow
                  ? formatAgentTermination(t, {
                      status,
                      reasonCode: item.reasonCode ?? liveAgent?.reasonCode,
                      termination:
                        item.termination ??
                        (liveAgent?.status === status ? liveAgent?.termination : undefined),
                    })
                  : undefined;
                const failureReason = isFailureRow
                  ? terminationText ?? formatAgentReason(t, {
                      reasonCode: item.reasonCode ?? liveAgent?.reasonCode,
                      reasonParams: item.reasonParams ?? liveAgent?.reasonParams,
                      status,
                      error:
                        item.interruptReason ??
                        item.abortReason ??
                        item.reason ??
                        item.error ??
                        liveAgent?.interruptReason ??
                        liveAgent?.abortReason ??
                        liveAgent?.error ??
                        rawPreview,
                    })
                  : undefined;
                let preview =
                  failureReason ?? (isPreviewRedundant(rawPreview, statusLabel) ? "" : rawPreview);
                if (!preview && group.secondaryItems.length > 0) {
                  const fallbackSecondary = group.secondaryItems[group.secondaryItems.length - 1];
                  const secPreview = extractReportPreview(fallbackSecondary, "", isZh);
                  if (!isPreviewRedundant(secPreview, statusLabel)) {
                    preview = secPreview;
                  }
                }
                const isGroupExpanded = groupRows.isOpen(group.key);
                const isRowFollowUpOpen = followUpKey === group.key;
                const itemBodyText = item.body ?? item.summary ?? "";
                const secondaryCount = group.secondaryItems.length;
                const allSecondaryNotices =
                  secondaryCount > 0 && group.noticeCount === secondaryCount;
                const toggleGroup = () => groupRows.toggle(group.key);

                return (
                  <div
                    key={group.key}
                    className={cn(
                      "col-span-full grid grid-cols-subgrid",
                      isFailureRow &&
                        "bg-[color-mix(in_srgb,var(--danger)_4%,transparent)]",
                    )}
                  >
                    <div
                      onClick={toggleGroup}
                      className="group/row col-span-full grid min-h-[38px] cursor-pointer grid-cols-subgrid items-center py-1 transition-colors duration-[120ms] hover:bg-[var(--hover)]"
                    >
                      <span aria-hidden="true" />
                      <span className="inline-flex w-4 items-center justify-center">
                        <ReportStatusIndicator status={status} isNotice={notice} />
                      </span>
                      <span className="max-w-[168px] truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--fg)]">
                        {rowTitle}
                      </span>
                      {hasAnyRole && (
                        <span className="flex max-w-[96px] items-center">
                          {showRoleBadge && (
                            <span className="max-w-full truncate rounded-[5px] bg-[var(--surface)] px-1.5 py-[1px] text-[10.5px] leading-[15px] text-[var(--fg-subtle)]">
                              {roleLabel}
                            </span>
                          )}
                        </span>
                      )}
                      {!isGroupExpanded && preview ? (
                        <span
                          className={cn(
                            "min-w-0 truncate text-[12px]",
                            isFailureRow ? "text-[var(--danger)]" : "text-[var(--fg-subtle)]",
                          )}
                        >
                          {preview}
                        </span>
                      ) : (
                        <span aria-hidden="true" />
                      )}

                      <div className="flex shrink-0 items-center justify-end gap-2">
                        {secondaryCount > 0 && (
                          <span
                            className={cn(
                              "inline-flex h-[18px] shrink-0 items-center rounded-[5px] px-1.5 text-[10.5px] font-medium tabular-nums",
                              allSecondaryNotices
                                ? "bg-[color-mix(in_srgb,var(--warning)_10%,transparent)] text-[var(--warning)]"
                                : "bg-[var(--surface)] text-[var(--fg-subtle)]",
                            )}
                          >
                            {allSecondaryNotices
                              ? t("stream.inboxReport.noticeCountBadge", { count: secondaryCount })
                              : t("stream.inboxReport.totalItemsBadge", { count: group.items.length })}
                          </span>
                        )}
                        {durationText && (
                          <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                            {durationText}
                          </span>
                        )}
                        {statusLabel && (
                          <span
                            className={cn(
                              "shrink-0 text-right text-[11px] font-medium",
                              getStatusTextColorClass(status, notice),
                            )}
                          >
                            {statusLabel}
                          </span>
                        )}

                        {hasAnyChildSession &&
                          (childSessionId ? (
                            <Tooltip
                              content={t("stream.inboxReport.openSubagentTooltip", { name: displayName })}
                              side="top"
                            >
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void selectSession(childSessionId);
                                }}
                                aria-label={t("stream.inboxReport.openSubagentTooltip", { name: displayName })}
                                className="touch-reveal inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[var(--fg-subtle)] opacity-60 transition-[color,background-color,opacity] duration-[120ms] hover:bg-[var(--surface)] hover:text-[var(--fg)] hover:opacity-100 group-hover/row:opacity-100"
                              >
                                <ArrowUpRight className="size-3.5" strokeWidth={1.5} />
                              </button>
                            </Tooltip>
                          ) : (
                            <span aria-hidden="true" className="size-6 shrink-0" />
                          ))}

                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            toggleGroup();
                          }}
                          aria-label={displayName}
                          aria-expanded={isGroupExpanded}
                          className="inline-flex size-3.5 shrink-0 cursor-pointer items-center justify-center text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                        >
                          <ChevronRight
                            className={cn(
                              "size-3.5 transition-transform duration-[160ms] ease-[var(--ease)]",
                              isGroupExpanded && "rotate-90",
                            )}
                            strokeWidth={1.5}
                          />
                        </button>
                      </div>
                      <span aria-hidden="true" />
                    </div>

                    {isFailureRow && targetAgentId && (
                      <div className="col-span-full flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)]/70 px-3 py-1.5 pl-9">
                        <span
                          className={cn(
                            "inline-flex min-w-0 flex-1 gap-1.5 text-[11.5px] text-[var(--fg-muted)]",
                            terminationText ? "basis-full items-start" : "items-center",
                          )}
                        >
                          <AlertTriangle
                            className={cn(
                              "size-3 shrink-0 text-[var(--warning)]",
                              terminationText && "mt-[3px]",
                            )}
                            strokeWidth={1.5}
                          />
                          <span
                            className={
                              terminationText
                                ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
                                : "truncate"
                            }
                          >
                            {failureReason}
                          </span>
                        </span>
                        <AgentRecoveryActions
                          compact
                          agentId={targetAgentId}
                          agentName={displayName}
                          role={role}
                          status={status}
                          continuable={item.continuable ?? liveAgent?.continuable}
                          inPlaceRecoverable={
                            liveAgent?.inPlaceRecoverable ?? item.inPlaceRecoverable
                          }
                          rawError={liveAgent?.error ?? item.error ?? item.reasonParams?.error}
                          currentModel={item.model ?? liveAgent?.servedModel ?? liveAgent?.model}
                          currentEffort={liveAgent?.thinkingLevel}
                          followUpOpen={isRowFollowUpOpen}
                          onToggleFollowUp={() =>
                            setFollowUpKey((prev) => (prev === group.key ? null : group.key))
                          }
                        />
                      </div>
                    )}

                    {isFailureRow && targetAgentId && (
                      <div className="col-span-full">
                        <AgentFollowUpDisclosure
                          open={isRowFollowUpOpen}
                          agentId={targetAgentId}
                          agentName={displayName}
                          parentSessionId={
                            liveAgent?.parentSessionId ?? activeSessionId ?? undefined
                          }
                          role={role}
                          assignment={liveAgent?.assignment}
                          status={status}
                          continuable={item.continuable ?? liveAgent?.continuable}
                          onClose={() => setFollowUpKey(null)}
                          className="pl-9"
                        />
                      </div>
                    )}

                    <div
                      className="ui-disclosure col-span-full"
                      data-open={isGroupExpanded ? "true" : "false"}
                      inert={!isGroupExpanded || undefined}
                    >
                      <div className="ui-disclosure-inner">
                        <ReportBodyContent
                          rawBody={itemBodyText}
                          model={item.model ?? liveAgent?.servedModel ?? liveAgent?.model}
                          durationText={durationText}
                          truncated={item.truncated}
                          modelSwitch={item.modelSwitch ?? liveAgent?.modelSwitch}
                          childSessionId={childSessionId}
                          onOpenSession={(sid) => void selectSession(sid)}
                        />
                        {secondaryCount > 0 && (
                          <SecondaryReportList
                            items={group.secondaryItems}
                            liveAgentStatus={liveAgent?.status}
                            allNotices={allSecondaryNotices}
                          />
                        )}
                      </div>
                    </div>
                  </div>
                );
              })}

              {hiddenGroupCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowAllGroups(true)}
                  className="col-span-full flex h-8 w-full cursor-pointer items-center justify-center gap-1 text-[11.5px] font-medium text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
                >
                  <span>
                    {t("stream.inboxReport.showMoreGroups", { count: hiddenGroupCount })}
                  </span>
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    );
  }

  // Single-item inbox delivery
  const primary = items[0];
  const targetAgentId =
    primary?.agentId ??
    (primary?.kind.startsWith("agent.") ? primary.sourceId : undefined);
  const liveAgent = targetAgentId ? agentById[targetAgentId] : undefined;
  const fallbackEnvelope = primary?.body ? undefined : stripDeliveryEnvelope(text);
  const rawBody = primary?.body ?? fallbackEnvelope?.body ?? text;
  const primaryNoticeTitle = noticeTitle(i18n, primary?.notice);
  const displayName = primaryNoticeTitle
    ? primaryNoticeTitle
    : primary
      ? cleanReportDisplayName(
          primary.title,
          primary.name ?? liveAgent?.name,
          primary.role ?? liveAgent?.role,
        )
      : t("stream.inboxReport.defaultTitle");
  const role = primary?.role ?? liveAgent?.role;
  const roleLabel = role ? getLocalizedRoleLabel(role, t, roleLabels) : undefined;
  const showSingleRoleBadge = Boolean(
    roleLabel && roleLabel.toLowerCase() !== displayName.toLowerCase(),
  );
  const singleTitle =
    showSingleRoleBadge && roleLabel
      ? stripRedundantRolePrefix(displayName, roleLabel)
      : displayName;
  const notice = primary ? isReportNoticeItem(primary) : false;
  const status = primary
    ? resolveReportItemStatus(primary, liveAgent?.status, liveAgent)
    : undefined;
  const statusLabel = status ? formatReportStatus(t, status, isZh) : undefined;
  const isFailureCard = !notice && isReportFailureOrInterruptStatus(status);
  const durationText = formatDurationMs(primary?.durationMs) ?? fallbackEnvelope?.durationText;
  const childSessionId = resolveChildSessionId(primary);
  const rawPreview = primaryNoticeTitle ? "" : extractReportPreview(primary, text, isZh);
  const terminationText = isFailureCard
    ? formatAgentTermination(t, {
        status,
        reasonCode: primary?.reasonCode ?? liveAgent?.reasonCode,
        termination:
          primary?.termination ??
          (liveAgent?.status === status ? liveAgent?.termination : undefined),
      })
    : undefined;
  const failureReason = isFailureCard
    ? terminationText ?? formatAgentReason(t, {
        reasonCode: primary?.reasonCode ?? liveAgent?.reasonCode,
        reasonParams: primary?.reasonParams ?? liveAgent?.reasonParams,
        status,
        error:
          primary?.interruptReason ??
          primary?.abortReason ??
          primary?.reason ??
          primary?.error ??
          liveAgent?.interruptReason ??
          liveAgent?.abortReason ??
          liveAgent?.error ??
          rawPreview,
      })
    : undefined;
  const preview =
    failureReason ?? (isPreviewRedundant(rawPreview, statusLabel) ? "" : rawPreview);
  const isSingleFollowUpOpen = followUpKey === "__single__";

  return (
    <div
      data-testid="inbox-report-card"
      data-report-status={status}
      className={cn(
        "overflow-hidden rounded-[12px] border bg-[var(--surface-raised)] transition-colors duration-[120ms]",
        isFailureCard
          ? status === "aborted"
            ? "border-[color-mix(in_srgb,var(--warning)_32%,var(--border))]"
            : "border-[color-mix(in_srgb,var(--danger)_30%,var(--border))]"
          : "border-[var(--border)]",
      )}
    >
      <div
        className={cn(
          "group/row flex min-h-[38px] items-center gap-2 px-3 py-1 transition-colors duration-[120ms] hover:bg-[var(--hover)]",
          isFailureCard &&
            (status === "aborted"
              ? "bg-[color-mix(in_srgb,var(--warning)_4%,transparent)]"
              : "bg-[color-mix(in_srgb,var(--danger)_4%,transparent)]"),
        )}
      >
        <button
          type="button"
          onClick={toggleExpanded}
          aria-expanded={expanded}
          className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left"
        >
          <span className="inline-flex w-4 shrink-0 items-center justify-center">
            <ReportSourceIcon kind={primary?.kind} role={role} />
          </span>
          <span className="max-w-[200px] shrink-0 truncate text-[12.5px] font-medium tracking-[-0.01em] text-[var(--fg)]">
            {singleTitle}
          </span>
          {showSingleRoleBadge && (
            <span className="shrink-0 rounded-[5px] bg-[var(--surface)] px-1.5 py-[1px] text-[10.5px] leading-[15px] text-[var(--fg-subtle)]">
              {roleLabel}
            </span>
          )}
          {!expanded && preview ? (
            <span
              className={cn(
                "min-w-0 flex-1 truncate text-[12px]",
                isFailureCard ? "text-[var(--danger)]" : "text-[var(--fg-subtle)]",
              )}
            >
              {preview}
            </span>
          ) : (
            <span className="min-w-0 flex-1" />
          )}
          {status && statusLabel && (
            <span
              className={cn(
                "inline-flex shrink-0 items-center gap-1.5 text-[11px] font-medium",
                getStatusTextColorClass(status, notice),
              )}
            >
              <ReportStatusIndicator status={status} isNotice={notice} />
              <span>{statusLabel}</span>
            </span>
          )}
          {durationText && (
            <span className="shrink-0 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
              {durationText}
            </span>
          )}
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              expanded && "rotate-90",
            )}
            strokeWidth={1.5}
          />
        </button>

        {childSessionId && (
          <Tooltip
            content={t("stream.inboxReport.openSubagentTooltip", { name: displayName })}
            side="top"
          >
            <button
              type="button"
              onClick={() => void selectSession(childSessionId)}
              aria-label={t("stream.inboxReport.openSubagentTooltip", { name: displayName })}
              className="touch-reveal inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-[6px] text-[var(--fg-subtle)] opacity-60 transition-[color,background-color,opacity] duration-[120ms] hover:bg-[var(--surface)] hover:text-[var(--fg)] hover:opacity-100 group-hover/row:opacity-100"
            >
              <ArrowUpRight className="size-3.5" strokeWidth={1.5} />
            </button>
          </Tooltip>
        )}
      </div>

      {isFailureCard && targetAgentId && (
        <div
          data-testid="inbox-report-recovery-bar"
          className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-3 py-2"
        >
          <span
            className={cn(
              "inline-flex min-w-0 flex-1 gap-1.5 text-[12px] text-[var(--fg-muted)]",
              terminationText ? "basis-full items-start" : "items-center",
            )}
          >
            <AlertTriangle
              className={cn(
                "size-3.5 shrink-0",
                terminationText && "mt-0.5",
                status === "aborted" ? "text-[var(--warning)]" : "text-[var(--danger)]",
              )}
              strokeWidth={1.5}
            />
            <span
              className={
                terminationText
                  ? "min-w-0 whitespace-pre-wrap [overflow-wrap:anywhere]"
                  : "truncate"
              }
            >
              {failureReason}
            </span>
          </span>
          <AgentRecoveryActions
            compact
            agentId={targetAgentId}
            agentName={displayName}
            role={role}
            status={status}
            continuable={primary?.continuable ?? liveAgent?.continuable}
            inPlaceRecoverable={
              liveAgent?.inPlaceRecoverable ?? primary?.inPlaceRecoverable
            }
            rawError={liveAgent?.error ?? primary?.error ?? primary?.reasonParams?.error}
            currentModel={primary?.model ?? liveAgent?.servedModel ?? liveAgent?.model}
            currentEffort={liveAgent?.thinkingLevel}
            followUpOpen={isSingleFollowUpOpen}
            onToggleFollowUp={() =>
              setFollowUpKey((prev) => (prev === "__single__" ? null : "__single__"))
            }
          />
        </div>
      )}

      {isFailureCard && targetAgentId && (
        <AgentFollowUpDisclosure
          open={isSingleFollowUpOpen}
          agentId={targetAgentId}
          agentName={displayName}
          parentSessionId={liveAgent?.parentSessionId ?? activeSessionId ?? undefined}
          role={role}
          assignment={liveAgent?.assignment}
          status={status}
          continuable={primary?.continuable ?? liveAgent?.continuable}
          onClose={() => setFollowUpKey(null)}
        />
      )}

      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
        inert={!expanded || undefined}
      >
        <div className="ui-disclosure-inner">
          {primaryNoticeTitle && primary?.notice ? (
            <NoticeAgentList notice={primary.notice} rawEnvelope={text} />
          ) : (
          <ReportBodyContent
            rawBody={rawBody}
            rawEnvelope={text}
            model={primary?.model ?? liveAgent?.servedModel ?? liveAgent?.model}
            durationText={durationText}
            truncated={primary?.truncated}
            modelSwitch={primary?.modelSwitch ?? liveAgent?.modelSwitch}
            childSessionId={childSessionId}
            onOpenSession={(sid) => void selectSession(sid)}
          />
          )}
        </div>
      </div>
    </div>
  );
});
