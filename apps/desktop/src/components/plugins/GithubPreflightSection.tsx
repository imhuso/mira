import { ChevronRight, RotateCw } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { formatUserError } from "../../lib/humanize-error.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import { getCoreClient } from "../../store/session-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { Button } from "../ui/button.tsx";
import { StatusDot, type StatusTone } from "../ui/status-dot.tsx";

/** Item ids reported by `github.preflight`, in display order. */
export const PREFLIGHT_ITEM_ORDER = [
  "repo_read",
  "issues_read",
  "issues_write",
  "pulls_read",
  "pulls_write",
  "contents_read",
  "checks_read",
  "statuses_read",
] as const;

export type PreflightItemState = "ok" | "missing_permission" | "unverifiable" | "network_error";

/** Subset of the plugin's `PreflightItem` this section renders. */
export interface PreflightItemView {
  readonly id: string;
  readonly state: PreflightItemState;
  readonly reason?: string;
}

/** Subset of the plugin's `PreflightReport` this section renders. */
export interface PreflightReportView {
  readonly repo: string;
  readonly lang: "zh" | "en";
  readonly checkedAt: number;
  readonly items: readonly PreflightItemView[];
  readonly hasMissing: boolean;
  /** Fix-it guidance produced by the plugin (single source; never written here). */
  readonly guidance: string;
}

const K = "settings.plugins.githubPreflightPanel";

/** "No CI detected" is an ok state with a neutral remark, never a permission problem. */
export function isNoCi(item: PreflightItemView): boolean {
  return item.state === "ok" && item.reason === "no_ci";
}

function itemTone(item: PreflightItemView | undefined): StatusTone {
  if (!item) return "idle";
  if (isNoCi(item)) return "idle";
  switch (item.state) {
    case "ok":
      return "ok";
    case "missing_permission":
      return "error";
    default:
      return "waiting";
  }
}

type Summary = "loading" | "error" | "missing" | "partial" | "ok";

function summaryOf(report: PreflightReportView | null, error: string | null): Summary {
  if (error && !report) return "error";
  if (!report) return "loading";
  if (report.hasMissing || report.items.some((i) => i.state === "missing_permission")) {
    return "missing";
  }
  if (report.items.some((i) => i.state !== "ok")) return "partial";
  return "ok";
}

const SUMMARY_TONE: Record<Summary, StatusTone> = {
  loading: "running",
  error: "error",
  missing: "error",
  partial: "waiting",
  ok: "ok",
};

export interface GithubPreflightViewProps {
  readonly report: PreflightReportView | null;
  readonly checking: boolean;
  /** Already humanized error text (see `formatUserError`). */
  readonly error: string | null;
  readonly guidanceOpen: boolean;
  readonly onToggleGuidance: () => void;
  readonly onRecheck: () => void;
}

/**
 * Presentational part of the credential permission panel. Always renders one row per
 * known item so the card keeps the same height while loading or re-checking.
 */
export function GithubPreflightView({
  report,
  checking,
  error,
  guidanceOpen,
  onToggleGuidance,
  onRecheck,
}: GithubPreflightViewProps) {
  const { t } = useTranslation();
  const summary = summaryOf(report, error);
  const missingCount =
    report?.items.filter((i) => i.state === "missing_permission").length ?? 0;
  const showGuidance = summary === "missing" && Boolean(report?.guidance);
  const guidance = useDisclosurePresence(showGuidance && guidanceOpen);
  const byId = new Map(report?.items.map((i) => [i.id, i]) ?? []);

  const title =
    checking && !report ? t(`${K}.summary.loading`) : t(`${K}.summary.${summary}`, { count: missingCount });
  const description =
    error ??
    (report
      ? t(`${K}.checkedAt`, {
          repo: report.repo,
          time: new Date(report.checkedAt).toLocaleTimeString([], {
            hour: "2-digit",
            minute: "2-digit",
          }),
        })
      : "");

  return (
    <section className="space-y-2" data-testid="github-preflight">
      <div>
        <h4 className="text-[11.5px] font-medium text-[var(--fg-subtle)]">{t(`${K}.title`)}</h4>
        <p className="mt-0.5 text-[11.5px] text-[var(--fg-muted)]">{t(`${K}.hint`)}</p>
      </div>
      <div className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] shadow-[var(--shadow-card)]">
        <div className="flex min-h-[60px] items-center justify-between gap-4 px-4 py-3">
          <div className="min-w-0 flex-1">
            <div
              className="flex items-center gap-2 text-[13px] font-medium text-[var(--fg)]"
              data-preflight-summary={summary}
            >
              <StatusDot tone={checking ? "running" : SUMMARY_TONE[summary]} size="sm" />
              <span className="truncate">{title}</span>
            </div>
            <div className="mt-0.5 min-h-[18px] truncate text-[12px] text-[var(--fg-muted)]">
              {description}
            </div>
          </div>
          <Button size="sm" variant="secondary" disabled={checking} onClick={onRecheck}>
            <RotateCw className={cn(checking && "animate-spin")} />
            {t(`${K}.recheck`)}
          </Button>
        </div>
        <ul className="border-t border-[var(--border)] px-4 py-1.5">
          {PREFLIGHT_ITEM_ORDER.map((id) => {
            const item = byId.get(id);
            const noCi = item ? isNoCi(item) : false;
            const tone = itemTone(item);
            const text = !item
              ? ""
              : item.reason
                ? t(`${K}.reason.${item.reason}`, { defaultValue: t(`${K}.state.${item.state}`) })
                : t(`${K}.state.${item.state}`);
            return (
              <li
                key={id}
                className="flex min-h-7 items-start gap-2 py-[5px] text-[12.5px] leading-[18px]"
                data-preflight-item={id}
                data-preflight-state={item?.state ?? "pending"}
                data-preflight-kind={
                  noCi ? "no_ci" : item?.state === "missing_permission" ? "missing" : undefined
                }
              >
                <StatusDot tone={tone} size="sm" className="mt-[3px]" />
                <span className="w-[150px] shrink-0 truncate text-[var(--fg)]">{t(`${K}.item.${id}`)}</span>
                <span
                  className={cn(
                    "min-w-0 flex-1 break-words transition-colors duration-[120ms] ease-[var(--ease)]",
                    tone === "error"
                      ? "text-[var(--danger)]"
                      : tone === "waiting"
                        ? "text-[var(--warning)]"
                        : "text-[var(--fg-muted)]",
                  )}
                >
                  {text}
                </span>
              </li>
            );
          })}
        </ul>
        {showGuidance && (
          <div className="border-t border-[var(--border)]">
            <button
              type="button"
              aria-expanded={guidanceOpen}
              onClick={onToggleGuidance}
              className="flex h-9 w-full cursor-pointer items-center gap-1.5 px-4 text-left text-[12.5px] text-[var(--fg-muted)] transition-colors duration-[120ms] ease-[var(--ease)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-[var(--accent-ring)]"
            >
              <ChevronRight
                className={cn(
                  "size-3.5 transition-transform duration-[120ms] ease-[var(--ease)]",
                  guidanceOpen && "rotate-90",
                )}
                strokeWidth={1.5}
              />
              {t(`${K}.guidance`)}
            </button>
            <div className="ui-disclosure" data-open={guidanceOpen ? "true" : "false"}>
              <div className="ui-disclosure-inner" inert={!guidanceOpen || undefined}>
                {guidance.mounted && (
                  <div
                    data-testid="github-preflight-guidance"
                    className="px-4 pb-3 text-[12px] leading-[1.6] text-[var(--fg-muted)]"
                  >
                    <MarkdownContent
                      content={report?.guidance ?? ""}
                      enableShellActions
                      inlineShellOutput
                    />
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * "Credential permissions" block of the GitHub Issues plugin settings. On mount it asks
 * for the cached preflight (the plugin runs one when there is none, or when the cached
 * one is in another language); "Re-check" always runs a fresh read-only check.
 */
export function GithubPreflightSection() {
  const { t, i18n } = useTranslation();
  const lang: "zh" | "en" = (i18n.resolvedLanguage ?? i18n.language ?? "").startsWith("en")
    ? "en"
    : "zh";
  const [report, setReport] = useState<PreflightReportView | null>(null);
  const [checking, setChecking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guidanceOpen, setGuidanceOpen] = useState(false);
  const requestRef = useRef(0);

  const run = useCallback(
    async (cached: boolean) => {
      const requestId = ++requestRef.current;
      setChecking(true);
      try {
        const res = await getCoreClient().query<
          { lang: "zh" | "en"; cached: boolean },
          PreflightReportView
        >({ name: "github.preflight", params: { lang, cached } });
        if (requestId !== requestRef.current) return;
        setReport(res);
        setError(null);
      } catch (err) {
        if (requestId !== requestRef.current) return;
        setError(formatUserError(err, t));
      } finally {
        if (requestId === requestRef.current) setChecking(false);
      }
    },
    [lang, t],
  );

  useEffect(() => {
    void run(true);
  }, [run]);

  return (
    <GithubPreflightView
      report={report}
      checking={checking}
      error={error}
      guidanceOpen={guidanceOpen}
      onToggleGuidance={() => setGuidanceOpen((v) => !v)}
      onRecheck={() => void run(false)}
    />
  );
}
