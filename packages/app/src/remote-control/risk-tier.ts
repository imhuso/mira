import type {
  AttentionAction,
  AttentionItem,
  ChannelActionCard,
  ChannelCardAction,
  RemoteControlApprovalPolicy,
} from "@mira/ui-api";
import { buildDeepLinkUri } from "../deeplink-service.ts";

export type RemoteApprovalTier = "single-allow" | "app-only";

const HIGH_RISK_APPROVAL_RE = new RegExp(
  [
    // Git push / tag / destructive branch or history ops / release / merge
    "\\bgit\\s+push\\b",
    "\\bgit\\s+reset\\s+--hard\\b",
    "\\bgit\\s+branch\\s+-D\\b",
    "\\bgit\\s+tag\\s+-d\\b",
    "\\bgh\\s+(?:pr\\s+merge|release\\b)",
    // Package / container / infra publishing & deployment
    "\\b(?:npm|pnpm|yarn|bun|cargo)\\s+publish\\b",
    "\\btwine\\s+upload\\b",
    "\\bdocker\\s+push\\b",
    "\\b(?:kubectl|terraform|helm)\\s+(?:apply|delete|destroy|upgrade|uninstall)\\b",
    // File or directory deletion / destructive disk ops
    "(?:^|[\\s;&|])(?:rm|rmdir|unlink|shred|mkfs)\\s+",
    "\\bdd\\s+if=",
    "\\bsudo\\s+",
    "\\bDROP\\s+(?:DATABASE|SCHEMA|TABLE)\\b",
    // Secret / credential / keychain reads or writes
    "(?:^|[\\s/'\"])\\.env(?:\\.[A-Za-z0-9_-]+)?(?=$|[\\s'\"])",
    "\\bsecurity\\s+find-(?:generic|internet)-password\\b",
    "\\bkeychain\\b",
    "\\bprivate[_-]?key\\b",
    "\\bid_(?:rsa|ed25519)\\b",
    "\\.(?:pem|p8|p12|pfx)\\b",
  ].join("|"),
  "i",
);

const MCP_ACTION_RE = /(?:^|[\s·:])mcp(?:__|:|\.|-|\b)/i;

function isHighRiskDetailObject(detail: string | undefined): boolean {
  if (!detail) return false;
  const trimmed = detail.trim();
  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        parsed.dangerFloor === true ||
        parsed.mandatoryHuman === true ||
        parsed.mcp === true ||
        typeof parsed.ruleId === "string" ||
        typeof parsed.mcpServer === "string" ||
        parsed.severity === "high" ||
        parsed.severity === "critical"
      ) {
        return true;
      }
      for (const field of ["command", "path", "tool", "action", "summary", "reason"]) {
        const val = parsed[field];
        if (typeof val === "string") {
          if (MCP_ACTION_RE.test(val) || HIGH_RISK_APPROVAL_RE.test(val)) {
            return true;
          }
        }
      }
    } catch {
      // Fall back to raw text inspection
    }
  }
  return MCP_ACTION_RE.test(trimmed) || HIGH_RISK_APPROVAL_RE.test(trimmed);
}

/**
 * Classifies whether a tool approval `AttentionItem` can be single-use approved
 * over IM (`"single-allow"`) or must be handled inside the Mira Desktop/iOS App (`"app-only"`).
 */
export function classifyRemoteApprovalTier(
  item: AttentionItem,
  policy: RemoteControlApprovalPolicy,
): RemoteApprovalTier {
  if (policy === "off") {
    return "app-only";
  }
  if (item.riskLevel === "high") {
    return "app-only";
  }
  if (
    MCP_ACTION_RE.test(item.title) ||
    MCP_ACTION_RE.test(item.summary) ||
    HIGH_RISK_APPROVAL_RE.test(item.title) ||
    HIGH_RISK_APPROVAL_RE.test(item.summary) ||
    isHighRiskDetailObject(item.detail)
  ) {
    return "app-only";
  }
  return "single-allow";
}

function toCardActionStyle(
  action: AttentionAction,
): "primary" | "danger" | "default" {
  if (action.destructive) return "danger";
  if (action.primary) return "primary";
  return "default";
}

function buildDeepLinkForItem(item: AttentionItem): string | undefined {
  if (item.sessionId) {
    return buildDeepLinkUri({
      kind: "session",
      sessionId: item.sessionId,
      ...(item.cwd ? { cwd: item.cwd } : {}),
    });
  }
  return buildDeepLinkUri({ kind: "page", pageId: "attention" });
}

/**
 * Projects an `AttentionItem` into a platform-neutral `ChannelActionCard` together
 * with the allowed subset of `AttentionAction`s executable over `remote-chat`.
 */
export function buildRemoteActionCard(
  cardId: string,
  item: AttentionItem,
  approvalPolicy: RemoteControlApprovalPolicy,
): {
  readonly card: ChannelActionCard;
  readonly executableActions: ReadonlyMap<string, AttentionAction>;
  readonly approvalTier?: RemoteApprovalTier;
} {
  const deepLink = buildDeepLinkForItem(item);
  const metaParts: string[] = [];
  if (item.projectName) metaParts.push(`项目：${item.projectName}`);
  if (item.sessionTitle) metaParts.push(`会话：${item.sessionTitle}`);
  // Short id lets the user search the session in Mira; IM cards carry no `mira://` links.
  if (item.sessionId) metaParts.push(`ID ${item.sessionId.slice(0, 8)}`);
  const headerLine = metaParts.length > 0 ? `${metaParts.join(" · ")}\n` : "";

  if (item.kind === "approval") {
    const tier = classifyRemoteApprovalTier(item, approvalPolicy);
    if (tier === "app-only") {
      return {
        approvalTier: "app-only",
        executableActions: new Map(),
        card: {
          id: cardId,
          title: item.title,
          body: `${headerLine}${item.summary}\n（高风险或需审阅操作，仅支持在 Mira 应用内处理）`,
          actions: [],
          deepLink,
        },
      };
    }

    // Low-risk approval: allow ONLY single-use approval (`allow_once`) + `deny`; never `allow_session`.
    const filtered = item.actions.filter((a) => {
      if (a.id === "allow_session") return false;
      if (
        a.command === "session.respond" &&
        a.params.scope === "session"
      ) {
        return false;
      }
      return true;
    });

    const executable = new Map<string, AttentionAction>();
    const cardActions: ChannelCardAction[] = [];
    for (const act of filtered) {
      executable.set(act.id, act);
      cardActions.push({
        id: act.id,
        label: act.id === "allow_once" ? "批准" : act.label,
        style: toCardActionStyle(act),
      });
    }

    return {
      approvalTier: "single-allow",
      executableActions: executable,
      card: {
        id: cardId,
        title: item.title,
        body: `${headerLine}${item.summary}`,
        actions: cardActions,
        deepLink,
      },
    };
  }

  const executable = new Map<string, AttentionAction>();
  const cardActions: ChannelCardAction[] = [];
  for (const act of item.actions) {
    executable.set(act.id, act);
    cardActions.push({
      id: act.id,
      label: act.label,
      style: toCardActionStyle(act),
    });
  }

  return {
    executableActions: executable,
    card: {
      id: cardId,
      title: item.title,
      body: item.card?.body ?? `${headerLine}${item.summary}`,
      actions: cardActions,
      deepLink,
    },
  };
}
