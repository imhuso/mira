import { ArrowUpRight, Clock, Code2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { AgentModelSwitchView } from "../../lib/agent-reasons.ts";
import { cn } from "../../lib/cn.ts";
import type { ResolvedNotice } from "../../lib/inbox-notice.ts";
import { formatShortModel, type ParsedReportBody } from "../../lib/inbox-report-format.ts";
import { mergeTruncation, type ReportTruncation } from "../../lib/report-fields.ts";
import { getLocalizedRoleLabel } from "../../lib/role-display.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { useSessionStore } from "../../store/session-store.ts";
import { ModelSwitchNote } from "../agent-hub/ModelSwitchNote.tsx";
import { ConnectedModelIdentityCard } from "../models/ModelIdentityCard.tsx";
import { ModelIdentityLabel } from "../models/ModelIdentityLabel.tsx";
import { resolveModelRefIdentity } from "../models/model-display.ts";
import { Tooltip } from "../ui/tooltip.tsx";
import { ReportTruncationNote, StructuredYieldBody } from "./StructuredYieldBody.tsx";

function NoticeContent({ notice }: { readonly notice: ResolvedNotice }) {
  const { t } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  // A notice about one teammate already has that teammate as its heading.
  const agents = notice.title ? notice.notice.agents : [];

  return (
    <div className="space-y-1">
      {notice.details.length > 0 ? (
        <dl className="space-y-1 text-[12px] leading-[18px]">
          {notice.details.map(({ label, value }) => (
            <div key={label} className="flex gap-2.5">
              <dt className="shrink-0 text-[var(--fg-subtle)]">{label}</dt>
              <dd className="min-w-0 break-words">{value}</dd>
            </div>
          ))}
        </dl>
      ) : (
        notice.line && <p className="break-words">{notice.line}</p>
      )}
      {notice.termination && (
        <p className="break-words text-[12px] text-[var(--fg-muted)]">{notice.termination}</p>
      )}
      {agents.length > 0 && (
        <ul>
          {agents.map((agent) => (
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
    </div>
  );
}

/**
 * The first model whose display name is not simply the role label again. Team roles usually
 * run on a routing group named after the role, which would repeat the badge in the title bar.
 */
function useDistinctModel(
  models: readonly (string | undefined)[],
  roleLabel: string | undefined,
): string | undefined {
  const modelEntries = useSessionStore((s) => s.modelEntries);
  const providers = useSessionStore((s) => s.providers);
  const normalize = (text: string) => text.replace(/\s+/g, "").toLowerCase();
  return models.find((model) => {
    if (!formatShortModel(model)) return false;
    const name = resolveModelRefIdentity(model, modelEntries, providers)?.name;
    return !name || !roleLabel || normalize(name) !== normalize(roleLabel);
  });
}

export interface InboxReportBodyProps {
  readonly parsed: ParsedReportBody;
  readonly notice?: ResolvedNotice;
  /** Unmodified delivery, shown by the raw toggle. */
  readonly raw: string;
  /** Hides the content when the row above already shows all of it. */
  readonly footerOnly?: boolean;
  /** Candidates in order of preference. */
  readonly models?: readonly (string | undefined)[];
  readonly roleLabel?: string;
  readonly durationText?: string;
  readonly truncation?: ReportTruncation;
  readonly childSessionId?: string;
  readonly modelSwitch?: AgentModelSwitchView;
  readonly onOpenSession: (sessionId: string) => void;
  readonly className?: string;
}

/** Expanded content of one inbox item: a single card, a merged row or a secondary item. */
export function InboxReportBody({
  parsed,
  notice,
  raw,
  footerOnly = false,
  models = [],
  roleLabel,
  durationText,
  truncation: itemTruncation,
  childSessionId,
  modelSwitch,
  onOpenSession,
  className,
}: InboxReportBodyProps) {
  const { t } = useTranslation();
  const [showRaw, setShowRaw] = useState(false);
  const model = useDistinctModel(models, roleLabel);
  const truncation = notice ? undefined : mergeTruncation(parsed.truncation, itemTruncation);
  const openSession = childSessionId ? () => onOpenSession(childSessionId) : undefined;

  return (
    <div className={cn("text-[12.5px] leading-relaxed text-[var(--fg)]", className)}>
      {showRaw ? (
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-2.5 py-2 font-mono text-[11.5px] leading-[17px] text-[var(--fg-muted)]">
          {raw}
        </pre>
      ) : footerOnly ? null : notice ? (
        <NoticeContent notice={notice} />
      ) : (
        <StructuredYieldBody parsed={parsed} />
      )}

      {modelSwitch && <ModelSwitchNote modelSwitch={modelSwitch} className="mt-2" />}

      {(model || durationText || truncation || raw || openSession) && (
        <div className="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--fg-subtle)]">
          <div className="flex min-w-0 flex-wrap items-center gap-2.5">
            {model && (
              <Tooltip
                rich
                touchPopover
                contentClassName="px-2.5 py-2"
                content={<ConnectedModelIdentityCard model={model} />}
                side="top"
              >
                <ModelIdentityLabel
                  model={model}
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
            {truncation && <ReportTruncationNote truncation={truncation} onOpen={openSession} />}
          </div>
          <div className="ml-auto flex items-center gap-1.5">
            {raw && (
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
            )}
            {openSession && !truncation && (
              <button
                type="button"
                onClick={openSession}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <span>{t("stream.inboxReport.openSource")}</span>
                <ArrowUpRight className="size-3 shrink-0" strokeWidth={1.5} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
