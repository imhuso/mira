import { ArrowUpRight, ChevronRight, Code2, Globe } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";
import type { PresentedWebSearchData } from "../../lib/web-search-display.ts";
import { InlineRichText } from "../InlineRichText.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

const DEFAULT_VISIBLE_SOURCES = 5;

export interface WebSearchCardProps {
  readonly data: PresentedWebSearchData;
  readonly cwd?: string;
  readonly collapsed?: boolean;
  readonly onToggleCollapse?: () => void;
  readonly onToggleRaw?: () => void;
}

export const WebSearchCard = memo(function WebSearchCard({
  data,
  cwd,
  collapsed = false,
  onToggleCollapse,
  onToggleRaw,
}: WebSearchCardProps) {
  const { t } = useTranslation();
  const [showAllSources, setShowAllSources] = useState(false);
  const bodyDisclosure = useDisclosurePresence(!collapsed);
  const extraDisclosure = useDisclosurePresence(showAllSources);

  const primarySources = data.sources.slice(0, DEFAULT_VISIBLE_SOURCES);
  const extraSources = data.sources.slice(DEFAULT_VISIBLE_SOURCES);
  const hiddenCount = extraSources.length;

  const authBadgeText =
    data.authMode === "api_key"
      ? t("stream.webSearch.authApiKey")
      : data.authMode === "endpoint"
        ? t("stream.webSearch.authEndpoint")
        : data.authMode === "keyless"
          ? t("stream.webSearch.authKeyless")
          : null;

  const renderSourceRow = (
    src: PresentedWebSearchData["sources"][number],
    idx: number,
    withTopBorder: boolean,
  ) => {
    const metaText =
      src.domain && src.ageLabel
        ? `${src.domain} · ${src.ageLabel}`
        : src.domain || src.ageLabel || "";

    return (
      <li
        key={`${idx}:${src.url}`}
        className={cn(
          "px-3 py-2 transition-colors duration-[120ms] hover:bg-[var(--hover)]",
          withTopBorder && "border-t border-[var(--border)]",
        )}
      >
        <div className="flex items-center justify-between gap-2">
          <Tooltip
            content={t("stream.webSearch.openSource", { url: src.url })}
          >
            <button
              type="button"
              onClick={() => void openExternalUrl(src.url)}
              className="group/src flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-left focus-visible:outline-none"
            >
              <span className="inline-flex size-[18px] shrink-0 items-center justify-center rounded-[5px] bg-[var(--surface)] font-mono text-[10.5px] font-medium text-[var(--fg-muted)] select-none">
                {src.monogram}
              </span>
              <span className="truncate text-[12.5px] font-medium text-[var(--fg)] transition-colors duration-[120ms] group-hover/src:text-[var(--brand)]">
                {src.title}
              </span>
              <ArrowUpRight
                className="size-3 shrink-0 text-[var(--fg-subtle)] opacity-60 transition-opacity duration-[120ms] group-hover/src:text-[var(--brand)] group-hover/src:opacity-100"
                strokeWidth={1.5}
              />
            </button>
          </Tooltip>

          {metaText && (
            <span className="shrink-0 font-sans text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
              {metaText}
            </span>
          )}
        </div>

        {src.snippet && (
          <p className="mt-1 pl-[26px] text-[12px] leading-[18px] text-[var(--fg-muted)] line-clamp-2">
            {src.snippet}
          </p>
        )}
      </li>
    );
  };

  const headerContent = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Globe
          className="size-3.5 shrink-0 text-[var(--tone-web)]"
          strokeWidth={1.5}
        />
        <span className="shrink-0 text-[12.5px] font-medium text-[var(--fg)]">
          {t("stream.webSearch.cardTitle")}
        </span>
        {data.query && (
          <span className="min-w-0 truncate font-mono text-[11.5px] text-[var(--fg-muted)]">
            {data.query}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-2">
        <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
          {authBadgeText ? `${data.providerLabel} · ${authBadgeText}` : data.providerLabel}
        </span>
        <span className="font-sans text-[11px] text-[var(--fg-subtle)] tabular-nums">
          {t("stream.webSearch.sourcesCount", { count: data.sources.length })}
        </span>
        {onToggleRaw && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              onToggleRaw();
            }}
            className="inline-flex h-5.5 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
          >
            <Code2 className="size-3" strokeWidth={1.5} />
            <span>{t("stream.viewRaw")}</span>
          </button>
        )}
        {onToggleCollapse && (
          <ChevronRight
            className={cn(
              "size-3.5 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              !collapsed && "rotate-90",
            )}
            strokeWidth={1.5}
          />
        )}
      </div>
    </>
  );

  return (
    <div className="overflow-hidden rounded-[12px] border border-[var(--border)] bg-[var(--code-bg)]">
      {onToggleCollapse ? (
        <button
          type="button"
          onClick={onToggleCollapse}
          aria-expanded={!collapsed}
          className="flex h-8 w-full cursor-pointer items-center justify-between gap-3 px-3 text-left transition-colors duration-[120ms] hover:bg-[var(--hover)]"
        >
          {headerContent}
        </button>
      ) : (
        <div className="flex h-8 items-center justify-between gap-3 px-3">
          {headerContent}
        </div>
      )}

      <div
        className="ui-disclosure"
        data-open={!collapsed ? "true" : "false"}
        inert={collapsed || undefined}
      >
        <div className="ui-disclosure-inner">
          {bodyDisclosure.mounted && (
            <div className="border-t border-[var(--border)]">
          {data.notes.length > 0 && (
            <div className="border-b border-[var(--border)] px-3 py-1.5 text-[11.5px] text-[var(--fg-subtle)]">
              {data.notes.join(" · ")}
            </div>
          )}

          {data.answer && (
            <div className="border-b border-[var(--border)] px-3 py-2 text-[12.5px] leading-[19px] text-[var(--fg)] whitespace-pre-wrap [overflow-wrap:anywhere]">
              <InlineRichText text={data.answer} cwd={cwd} mode="prose" />
            </div>
          )}

          {data.sources.length === 0 ? (
            <div className="px-3 py-3 text-[12px] text-[var(--fg-subtle)]">
              {t("stream.webSearch.noSources")}
            </div>
          ) : (
            <ul>
              {primarySources.map((src, idx) =>
                renderSourceRow(src, idx, idx > 0),
              )}
            </ul>
          )}

          {hiddenCount > 0 && (
            <>
              <div
                className="ui-disclosure"
                data-open={showAllSources ? "true" : "false"}
                inert={!showAllSources || undefined}
              >
                <div className="ui-disclosure-inner">
                  {extraDisclosure.mounted && (
                    <ul>
                      {extraSources.map((src, idx) =>
                        renderSourceRow(
                          src,
                          DEFAULT_VISIBLE_SOURCES + idx,
                          true,
                        ),
                      )}
                    </ul>
                  )}
                </div>
              </div>

              <div className="border-t border-[var(--border)] px-3 py-1">
                <button
                  type="button"
                  onClick={() => setShowAllSources((v) => !v)}
                  className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)] tabular-nums"
                >
                  {showAllSources
                    ? t("stream.webSearch.collapseSources")
                    : t("stream.webSearch.showMoreSources", {
                        count: hiddenCount,
                      })}
                </button>
              </div>
            </>
          )}
        </div>
          )}
        </div>
      </div>
    </div>
  );
});
