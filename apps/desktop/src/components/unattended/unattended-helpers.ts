import type { TFunction } from "i18next";
import { pathKey, useProjectsStore } from "../../store/projects-store.ts";
import {
  useSessionStore,
  type SessionSummary,
} from "../../store/session-store.ts";
import type { UnattendedLedgerItemView } from "../../store/unattended-store.ts";

export const UNATTENDED_LEDGER_PAGE_ID = "core.unattended.ledger";
export const CUSTOM_CHOICE_SENTINEL = "__unattended_custom_choice__";

export interface CandidateOption {
  readonly value: string;
  readonly label: string;
  readonly consequence?: string;
  readonly isRecommended?: boolean;
}

export function basenameOf(rawPath: string): string {
  const clean = rawPath.replace(/[/\\]+$/, "");
  const idx = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
  return idx >= 0 ? clean.slice(idx + 1) : clean || rawPath;
}

export function isShortBlockerCode(code?: string): code is string {
  return typeof code === "string" && /^B\d+$/i.test(code.trim());
}

export function formatBlockerBadgeCode(code?: string, index?: number): string {
  if (isShortBlockerCode(code)) {
    return code.trim().toUpperCase();
  }
  return `#${(index ?? 0) + 1}`;
}

export function formatRelativeTimestamp(
  timestamp: number,
  language: string,
): string {
  const diffSec = Math.round((timestamp - Date.now()) / 1000);
  const absSec = Math.abs(diffSec);
  const isZh = language.toLowerCase().startsWith("zh");
  if (absSec < 45) {
    return isZh ? "刚刚" : "just now";
  }
  const rtf = new Intl.RelativeTimeFormat(isZh ? "zh-CN" : "en", {
    numeric: "auto",
    style: isZh ? "long" : "narrow",
  });
  if (absSec < 3600) {
    return rtf.format(Math.round(diffSec / 60), "minute");
  }
  if (absSec < 86400) {
    return rtf.format(Math.round(diffSec / 3600), "hour");
  }
  if (absSec < 86400 * 30) {
    return rtf.format(Math.round(diffSec / 86400), "day");
  }
  return new Intl.DateTimeFormat(isZh ? "zh-CN" : "en-US", {
    month: "short",
    day: "numeric",
  }).format(new Date(timestamp));
}

export function formatFullTimestamp(
  timestamp: number,
  language: string,
): string {
  const isZh = language.toLowerCase().startsWith("zh");
  return new Intl.DateTimeFormat(isZh ? "zh-CN" : "en-US", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(timestamp));
}

export function formatEntrySourceLabel(source: string, t: TFunction): string {
  switch (source) {
    case "lead":
      return t("unattended.ledger.sourceLead");
    case "system":
      return t("unattended.ledger.sourceSystem");
    case "user":
      return t("unattended.ledger.sourceUser");
    default:
      return t("unattended.ledger.sourceLead");
  }
}

export function formatDeciderLabel(
  entry: UnattendedLedgerItemView,
  t: TFunction,
): string {
  const decider = entry.decider;
  const kind = decider?.kind ?? "session";
  const label = decider?.label?.trim();
  switch (kind) {
    case "user":
      return t("unattended.ledger.deciderUser");
    case "secretary":
      return t("unattended.ledger.deciderSecretary");
    case "external":
      return label && label !== "外部驾驶员" && label !== "External driver"
        ? t("unattended.ledger.deciderExternalNamed", { name: label })
        : t("unattended.ledger.deciderExternal");
    case "session":
    default:
      return t("unattended.ledger.deciderSession");
  }
}

export function formatDecisionStatusLabel(
  entry: UnattendedLedgerItemView,
  t: TFunction,
): string {
  switch (entry.status) {
    case "reversed":
      return t("unattended.ledger.statusReversed");
    case "withdrawn":
      return t("unattended.ledger.statusWithdrawn");
    default:
      return t("unattended.ledger.statusActive");
  }
}

export function formatReversibilityLabel(
  entry: UnattendedLedgerItemView,
  t: TFunction,
): string {
  if (entry.reversible === true) {
    return t("unattended.ledger.reversibleYes");
  }
  if (entry.reversible === false) {
    return t("unattended.ledger.reversibleNo");
  }
  return t("unattended.ledger.reversibleUnknown");
}

export function formatDeliveryStateLabel(
  entry: UnattendedLedgerItemView,
  t: TFunction,
): string | null {
  switch (entry.delivery?.state) {
    case "pending":
      return t("unattended.ledger.deliveryPending");
    case "delivered":
      return t("unattended.ledger.deliveryDelivered");
    case "undelivered":
      return t("unattended.ledger.deliveryUndelivered");
    default:
      return null;
  }
}

export function hasDistinctDetailBody(item: UnattendedLedgerItemView): boolean {
  const raw = item.detail?.trim();
  if (!raw) return false;
  // Filter out synthetic summary strings built from structured fields (`卡点：... ｜ 选项：...`)
  if (
    (item.point || (item.options && item.options.length > 0) || item.recommend) &&
    (raw.startsWith("卡点：") ||
      raw.startsWith("选项：") ||
      raw.startsWith("推荐：") ||
      raw.includes(" ｜ 选项：") ||
      raw.includes(" ｜ 推荐："))
  ) {
    return false;
  }
  return true;
}

export function deriveBlockerOptions(
  item: UnattendedLedgerItemView,
  t: TFunction,
): readonly CandidateOption[] {
  const recLower = (item.recommend ?? "").toLowerCase();
  if (item.options && item.options.length > 0) {
    let matchedAny = false;
    const mapped = item.options.map((o) => {
      const labelLower = o.label.toLowerCase();
      const isRec =
        Boolean(recLower) &&
        (recLower.includes(labelLower) || labelLower.includes(recLower));
      if (isRec) matchedAny = true;
      return {
        value: o.label,
        label: o.label,
        consequence: o.consequence,
        isRecommended: isRec,
      };
    });
    if (!matchedAny && mapped.length > 0 && item.recommend) {
      return mapped.map((m, idx) =>
        idx === 0 ? { ...m, isRecommended: true } : m,
      );
    }
    return mapped;
  }

  if (item.recommend) {
    return [
      {
        value: item.recommend,
        label: t("unattended.quick.adoptRecommendLabel", {
          recommend: item.recommend,
        }),
        consequence: t("unattended.quick.fallbackContinueDesc"),
        isRecommended: true,
      },
      {
        value: t("unattended.quick.fallbackAcknowledgeLabel"),
        label: t("unattended.quick.fallbackAcknowledgeLabel"),
        consequence: t("unattended.quick.fallbackAcknowledgeDesc"),
        isRecommended: false,
      },
    ];
  }

  return [
    {
      value: t("unattended.quick.fallbackContinueLabel"),
      label: t("unattended.quick.fallbackContinueLabel"),
      consequence: t("unattended.quick.fallbackContinueDesc"),
      isRecommended: true,
    },
    {
      value: t("unattended.quick.fallbackAcknowledgeLabel"),
      label: t("unattended.quick.fallbackAcknowledgeLabel"),
      consequence: t("unattended.quick.fallbackAcknowledgeDesc"),
      isRecommended: false,
    },
  ];
}

export function resolveUnattendedSessionTitle(
  sessionId: string,
  sessions: readonly SessionSummary[],
  sessionTitles: Readonly<Record<string, string>>,
  t: TFunction,
): string | null {
  if (!sessionId || sessionId === "cli") return null;
  const fromMap = sessionTitles[sessionId]?.trim();
  if (fromMap) return fromMap;
  const found = sessions.find((x) => x.id === sessionId);
  if (found?.title?.trim()) return found.title.trim();
  return t("unattended.ledger.unnamedSession");
}

export function jumpToUnattendedSession(sessionId: string): void {
  const sessionStore = useSessionStore.getState();
  const projectStore = useProjectsStore.getState();
  const target = sessionStore.sessions.find((x) => x.id === sessionId);
  if (target) {
    const targetCwd = target.projectCwd ?? target.cwd;
    projectStore.ensureProjectsFromSessions([targetCwd]);
    const proj = useProjectsStore
      .getState()
      .projects.find((p) => pathKey(p.path) === pathKey(targetCwd));
    if (proj) {
      projectStore.setActiveProject(proj.id);
      if (proj.collapsed) {
        projectStore.toggleProjectCollapsed(proj.id);
      }
    }
    sessionStore.setCwd(target.cwd);
    if (target.archived) {
      void sessionStore.unarchiveSession(sessionId, { activate: true });
      return;
    }
  }
  sessionStore.selectSession(sessionId);
}
