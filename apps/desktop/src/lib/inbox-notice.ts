import { formatTokenCount } from "@mira/ui-api";
import type { TFunction } from "i18next";
import { i18n } from "../i18n/index.ts";
import type { InboxDeliveryItemMeta, InboxNoticeView } from "../store/session/types.ts";
import { formatAgentTermination } from "./agent-reasons.ts";
import { formatEnumValue } from "./report-fields.ts";
import { isPlainObject, readReportJson, stripTruncationNote } from "./report-json.ts";
import { getLocalizedRoleLabel, type RoleLabelLookup } from "./role-display.ts";

export interface NoticeDescription {
  /** Heading for notices that are not about one teammate; otherwise the teammate is the heading. */
  readonly title?: string;
  /** What happened, in one line. Empty when the title already says it all. */
  readonly line: string;
  /** Expanded view of `line`, when it has parts worth listing. */
  readonly details: readonly { readonly label: string; readonly value: string }[];
}

export interface NoticeFormatContext {
  readonly t: TFunction;
  readonly language?: string;
  readonly roleLabels?: RoleLabelLookup;
}

const NOTICE_KEY = "stream.inboxReport.notices";

function describeContextHandoff(
  params: Record<string, unknown>,
  { t, language }: NoticeFormatContext,
): string | undefined {
  const { usageTokens, thresholdTokens, usagePercent, thresholdPercent, contextWindow } = params;
  if (typeof usageTokens !== "number") return undefined;
  const tokens = (count: number) => formatTokenCount(count, language ?? i18n.language ?? "en");
  const usage = tokens(usageTokens);
  if (typeof usagePercent === "number" && typeof thresholdPercent === "number") {
    return typeof contextWindow === "number" && contextWindow > 0
      ? t(`${NOTICE_KEY}.contextHandoffPercent`, {
          percent: usagePercent,
          threshold: thresholdPercent,
          usage,
          window: tokens(contextWindow),
        })
      : t(`${NOTICE_KEY}.contextHandoffPercentOnly`, {
          percent: usagePercent,
          threshold: thresholdPercent,
        });
  }
  return typeof thresholdTokens === "number"
    ? t(`${NOTICE_KEY}.contextHandoff`, { usage, threshold: tokens(thresholdTokens) })
    : undefined;
}

function describeSilenceWatch(
  params: Record<string, unknown>,
  { t, roleLabels }: NoticeFormatContext,
): NoticeDescription {
  const separator = t("agentHub.waitingList.separator");
  const missing = (Array.isArray(params.missing) ? params.missing : [])
    .filter(isPlainObject)
    .flatMap((entry) => {
      if (typeof entry.kind !== "string") return [];
      const roles = (Array.isArray(entry.roles) ? entry.roles : [])
        .filter((role): role is string => typeof role === "string")
        .map((role) => getLocalizedRoleLabel(role, t, roleLabels));
      return [{ kind: formatEnumValue(entry.kind, t), roles: [...new Set(roles)] }];
    });
  const level =
    typeof params.level === "string" && params.level
      ? [{ label: t("stream.inboxReport.fields.rigor"), value: formatEnumValue(params.level, t) }]
      : [];
  const withMissing = (value: string) =>
    missing.length > 0
      ? [...level, { label: t("stream.inboxReport.fields.missing"), value }]
      : level;
  return {
    title: t(`${NOTICE_KEY}.${params.deliveryTarget === "pr" ? "silenceWatchPr" : "silenceWatch"}`),
    line: withMissing([...new Set(missing.map((m) => m.kind))].join(separator))
      .map((part) => t("stream.inboxReport.labelValue", part))
      .join(" · "),
    details: withMissing(
      missing
        .map(({ kind, roles }) =>
          roles.length > 0
            ? t("stream.inboxReport.kindWithRoles", { kind, roles: roles.join(separator) })
            : kind,
        )
        .join(separator),
    ),
  };
}

/** Older records do not say whether the rule was enforced; the line then leaves that out. */
function describeWatchAlert(params: Record<string, unknown>, { t }: NoticeFormatContext): string {
  const { rule, enforced, count, limit } = params;
  const ruleKey = (group: string): string | undefined => {
    const key = `${NOTICE_KEY}.${group}.${String(rule)}`;
    return /^[a-zA-Z]+$/.test(String(rule)) && i18n.exists(key) ? key : undefined;
  };
  const countedKey =
    typeof count === "number" && typeof limit === "number"
      ? ruleKey("watchRulesCounted")
      : undefined;
  const line = countedKey
    ? t(countedKey, { used: count, limit })
    : t(ruleKey("watchRules") ?? `${NOTICE_KEY}.watchRuleUnknown`);
  if (typeof enforced !== "boolean") return line;
  return t(`${NOTICE_KEY}.${enforced ? "watchBlocked" : "watchReminder"}`, { line });
}

/** Notices made of a title and some labelled values; values that are missing are left out. */
function describeEvent(
  code: string,
  params: Record<string, unknown>,
  { t }: NoticeFormatContext,
): NoticeDescription {
  const text = (key: string): string => {
    const value = params[key];
    if (Array.isArray(value)) {
      return value
        .filter((v) => typeof v === "string")
        .join(t("agentHub.waitingList.separator"));
    }
    return typeof value === "string" || typeof value === "number" ? String(value) : "";
  };
  const rows = (...keys: readonly string[]) =>
    keys.flatMap((key) =>
      text(key) ? [{ label: t(`${NOTICE_KEY}.labels.${key}`), value: text(key) }] : [],
    );
  const describe = (
    details: NoticeDescription["details"],
    values: Record<string, string> = {},
  ): NoticeDescription => ({
    title: t(`${NOTICE_KEY}.${code}`, values),
    line: details.map((part) => t("stream.inboxReport.labelValue", part)).join(" · "),
    details,
  });
  switch (code) {
    case "autopilot": {
      const key = `${NOTICE_KEY}.autopilot.${text("kind")}`;
      return {
        ...describe(rows("issueId")),
        title: i18n.exists(key) ? t(key) : t(`${NOTICE_KEY}.autopilot.other`),
      };
    }
    case "issueUpdated":
      return describe(
        [
          ...(params.contentChanged === true
            ? [
                {
                  label: t(`${NOTICE_KEY}.labels.change`),
                  value: t(`${NOTICE_KEY}.issueContentChanged`),
                },
              ]
            : []),
          ...rows("commentAuthors"),
        ],
        { issue: text("issueId") },
      );
    case "contractUpdated":
      return describe(rows("previousVersion"), { id: text("id"), version: text("version") });
    case "proposalAccepted":
    case "proposalRejected":
      return describe(rows("proposal", "summary", "reason"));
    case "worktreeKeptChanged":
    case "worktreeKeptInUse":
    case "worktreeRemoved":
      return {
        line: t(`${NOTICE_KEY}.${code}`),
        details: [
          { label: t(`${NOTICE_KEY}.labels.result`), value: t(`${NOTICE_KEY}.${code}`) },
          ...rows("users", "path", "patchPath"),
        ],
      };
    default:
      return describe(rows("reason", "question", "previousChoice", "choice", "note"));
  }
}

/** Localized rendering of a notice; undefined for unknown codes or unusable params. */
export function describeNotice(
  notice: InboxNoticeView,
  ctx: NoticeFormatContext,
): NoticeDescription | undefined {
  const { t } = ctx;
  const params: Record<string, unknown> = isPlainObject(notice.params) ? notice.params : {};
  const agents = Array.isArray(notice.agents) ? notice.agents : [];
  switch (notice.code) {
    case "agentsResumed":
    case "agentsInterrupted":
    case "agentsWaitingOnLead":
      return {
        title: t(`${NOTICE_KEY}.${notice.code}`, { count: agents.length }),
        line: "",
        details: [],
      };
    case "contextHandoff": {
      const line = describeContextHandoff(params, ctx);
      return line ? { line, details: [] } : undefined;
    }
    case "agentStalled":
    case "agentWaitingExternal": {
      const { minutes, limitMinutes } = params;
      if (typeof minutes !== "number" || typeof limitMinutes !== "number") return undefined;
      return {
        line: t(`${NOTICE_KEY}.${notice.code}`, { minutes, limit: limitMinutes }),
        details: [],
      };
    }
    case "silenceWatch":
      return describeSilenceWatch(params, ctx);
    case "verifierTerminated":
      return {
        ...(agents[0]?.name ? {} : { title: t(`${NOTICE_KEY}.verifierTerminatedTitle`) }),
        line:
          typeof params.missingKind === "string" && params.missingKind
            ? t(`${NOTICE_KEY}.verifierTerminated`, {
                kind: formatEnumValue(params.missingKind, t),
              })
            : t(`${NOTICE_KEY}.verifierTerminatedNoKind`),
        details: [],
      };
    case "watchAlert":
      return {
        ...(agents[0]?.name ? {} : { title: t(`${NOTICE_KEY}.unknownTitle`) }),
        line: describeWatchAlert(params, ctx),
        details: [],
      };
    case "autopilot":
    case "browserReady":
    case "browserClosed":
    case "browserTakenOver":
    case "browserHandedBack":
    case "issueUpdated":
    case "contractUpdated":
    case "decisionResolved":
    case "decisionChanged":
    case "decisionWithdrawn":
    case "proposalAccepted":
    case "proposalRejected":
    case "worktreeKeptChanged":
    case "worktreeKeptInUse":
    case "worktreeRemoved":
      return describeEvent(notice.code, params, ctx);
    default:
      return undefined;
  }
}

/** Drops the advice addressed to the lead model that follows a watch message. */
export function stripLeadInstructions(text: string): string {
  return text.replace(/(?:^|\s)(?:Suggestion|Lead hint):\s[\s\S]*$/, "").trim();
}

const HANDOFF_RE =
  /^Agent\s+"[^"]+"\s+reached\s+(?:([\d,]+) tokens|(\d+)% \((\d+)\/(\d+)\)|(\d+)%)\s+context usage\s+\(handoffNoticeAt=(?:([\d,]+) tokens|([\d.]+)%)\)\.?$/i;
const STALL_RE =
  /^Agent\s+"[^"]+"\s+has had no activity for\s+(\d+)m\s+\(stallMinutes=(\d+)m?\)\.?$/i;
const EXTERNAL_WAIT_RE =
  /^Agent\s+"[^"]+"\s+has been waiting for approval\/external input for\s+(\d+)m\s+\(limit\s+(\d+)m?\)\.?$/i;

/** Rebuilds a structured notice from the English text of records stored without one. */
export function parseLegacyNoticeText(text: string): InboxNoticeView | undefined {
  const trimmed = text.trim();
  const toNumber = (raw: string) => Number(raw.replace(/,/g, ""));
  const handoff = HANDOFF_RE.exec(trimmed);
  if (handoff) {
    const [, tokens, percent, used, window, barePercent, thresholdTokens, thresholdPercent] =
      handoff;
    return {
      code: "contextHandoff",
      agents: [],
      params: {
        usageTokens: toNumber(tokens ?? used ?? "0"),
        ...(thresholdTokens ? { thresholdTokens: toNumber(thresholdTokens) } : {}),
        ...((percent ?? barePercent) ? { usagePercent: Number(percent ?? barePercent) } : {}),
        ...(thresholdPercent ? { thresholdPercent: Number(thresholdPercent) } : {}),
        ...(window ? { contextWindow: Number(window) } : {}),
      },
    };
  }
  const stall = STALL_RE.exec(trimmed);
  const wait = stall ?? EXTERNAL_WAIT_RE.exec(trimmed);
  return wait
    ? {
        code: stall ? "agentStalled" : "agentWaitingExternal",
        agents: [],
        params: { minutes: Number(wait[1]), limitMinutes: Number(wait[2]) },
      }
    : undefined;
}

/** Older silence-watch and verifier notices delivered their payload as (possibly cut) JSON. */
function parseLegacyNoticePayload(item: InboxDeliveryItemMeta): InboxNoticeView | undefined {
  const isSilence = item.sourceId.startsWith("silence:");
  if (!isSilence && !item.sourceId.startsWith("verifier-terminated:")) return undefined;
  const parsed = readReportJson(stripTruncationNote(item.body ?? "").text)?.value;
  const payload = isPlainObject(parsed) ? parsed : {};
  if (isSilence) return { code: "silenceWatch", agents: [], params: payload };
  const name = typeof payload.agentName === "string" ? payload.agentName : item.name;
  return {
    code: "verifierTerminated",
    agents: name
      ? [
          {
            id: item.agentId ?? item.sourceId,
            name,
            ...(typeof payload.role === "string" ? { role: payload.role } : {}),
          },
        ]
      : [],
    params: payload,
  };
}

/** Watch records stored without a notice still name the rule: `watch:<agentId>:<rule>`. */
function parseWatchSource(item: InboxDeliveryItemMeta): InboxNoticeView | undefined {
  const match = /^watch:(.*):([^:]+)$/.exec(item.sourceId);
  if (!match) return undefined;
  const name = item.name ?? /^Watch alert \([^)]*\): (.+)$/.exec(item.title)?.[1];
  return {
    code: "watchAlert",
    agents: name ? [{ id: match[1]!, name }] : [],
    params: { rule: match[2]! },
  };
}

/** Autopilot events sent to the secretary: `Autopilot: <kind>` with `key=value` text for the model. */
function parseAutopilotEvent(item: InboxDeliveryItemMeta): InboxNoticeView | undefined {
  const kind = /^Autopilot: ([a-z_]+)$/.exec(item.title)?.[1];
  if (!kind || !item.sourceId.startsWith("autopilot:")) return undefined;
  const issueId = /\bissueId=(\S+)/.exec(item.body ?? "")?.[1];
  return { code: "autopilot", agents: [], params: { kind, ...(issueId ? { issueId } : {}) } };
}

export interface ResolvedNotice extends NoticeDescription {
  readonly notice: InboxNoticeView;
  /** Who ended the teammate and why, for a terminated verifier. */
  readonly termination?: string;
}

/** The notice of an inbox item, from its structured data or recovered from an older record. */
export function resolveItemNotice(
  item: InboxDeliveryItemMeta | undefined,
  ctx: NoticeFormatContext,
): ResolvedNotice | undefined {
  if (!item) return undefined;
  const autopilot = parseAutopilotEvent(item);
  if (item.kind !== "system.notice" && !item.notice && !autopilot) return undefined;
  const candidates = [
    item.notice,
    autopilot,
    parseLegacyNoticePayload(item),
    parseLegacyNoticeText(stripLeadInstructions(item.body ?? "")),
    parseWatchSource(item),
  ];
  for (const notice of candidates) {
    const description = notice && describeNotice(notice, ctx);
    if (!description) continue;
    const termination =
      notice.code === "verifierTerminated"
        ? formatAgentTermination(ctx.t, { status: "killed", termination: item.termination })
        : undefined;
    return { ...description, notice, ...(termination ? { termination } : {}) };
  }
  if (!item.notice) return undefined;
  // A newer Core may send codes this version does not know; its text is English for the lead.
  const agents = Array.isArray(item.notice.agents) ? item.notice.agents : [];
  return {
    notice: { ...item.notice, agents },
    ...(item.name || agents[0]?.name ? {} : { title: ctx.t(`${NOTICE_KEY}.unknownTitle`) }),
    line: ctx.t(`${NOTICE_KEY}.unknown`),
    details: [],
  };
}
