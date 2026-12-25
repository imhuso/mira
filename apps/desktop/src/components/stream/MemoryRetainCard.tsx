import { copyText } from "../../lib/clipboard.ts";
import { Brain, Check, ChevronRight, Code2, Copy } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  formatMemoryRetainPreview,
  type PresentedMemoryRetainData,
} from "../../lib/memory-display.ts";
import { useDisclosurePresence } from "../../lib/use-ui-motion.ts";

const DEFAULT_VISIBLE_ITEMS = 5;

export interface MemoryRetainCardProps {
  readonly data: PresentedMemoryRetainData;
  readonly collapsed?: boolean;
  readonly onToggleCollapse?: () => void;
  readonly onToggleRaw?: () => void;
}

export const MemoryRetainCard = memo(function MemoryRetainCard({
  data,
  collapsed = false,
  onToggleCollapse,
  onToggleRaw,
}: MemoryRetainCardProps) {
  const { t, i18n } = useTranslation();
  const [showAllItems, setShowAllItems] = useState(false);
  const [copied, setCopied] = useState(false);
  const bodyDisclosure = useDisclosurePresence(!collapsed);
  const extraDisclosure = useDisclosurePresence(showAllItems);

  const primaryItems = data.items.slice(0, DEFAULT_VISIBLE_ITEMS);
  const extraItems = data.items.slice(DEFAULT_VISIBLE_ITEMS);
  const hiddenCount = extraItems.length;

  const textToCopy = data.items
    .map((item) =>
      item.context ? `- ${item.content} (${item.context})` : `- ${item.content}`,
    )
    .join("\n");

  const handleCopy = () => {
    if (!textToCopy) return;
    void copyText(textToCopy).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    });
  };

  const titleLabel = data.isRunning
    ? t("stream.memoryRetain.savingTitle")
    : t("stream.memoryRetain.savedTitle", { count: data.count });

  const collapsedPreview = collapsed
    ? formatMemoryRetainPreview(data, i18n.language, 64)
    : null;

  const scopeLabel =
    data.scope === "global"
      ? t("stream.memoryRetain.scopeGlobal")
      : data.scope === "project"
        ? t("stream.memoryRetain.scopeProject")
        : null;

  const renderItemRow = (
    item: PresentedMemoryRetainData["items"][number],
    idx: number,
    withTopBorder: boolean,
  ) => (
    <li
      key={`${idx}:${item.content.slice(0, 32)}`}
      className={cn(
        "px-3 py-2",
        withTopBorder && "border-t border-[var(--border)]",
      )}
    >
      <div className="flex items-start gap-2">
        <span
          aria-hidden="true"
          className="mt-[7px] size-1.5 shrink-0 rounded-full bg-[var(--tone-agent)]/75"
        />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="font-sans text-[12.5px] leading-[19px] text-[var(--fg)] whitespace-pre-wrap [overflow-wrap:anywhere]">
            {item.content}
          </p>
          {(item.context || item.category || (item.tags && item.tags.length > 0)) && (
            <div className="flex flex-wrap items-center gap-1.5">
              {item.category && (
                <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
                  {item.category}
                </span>
              )}
              {item.tags?.map((tag) => (
                <span
                  key={tag}
                  className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] text-[var(--fg-subtle)]"
                >
                  #{tag}
                </span>
              ))}
              {item.context && (
                <span className="text-[11.5px] leading-[17px] text-[var(--fg-subtle)]">
                  {item.context}
                </span>
              )}
            </div>
          )}
        </div>
      </div>
    </li>
  );

  const headerContent = (
    <>
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {onToggleCollapse && (
          <ChevronRight
            className={cn(
              "size-3 shrink-0 text-[var(--fg-subtle)] transition-transform duration-[160ms] ease-[var(--ease)]",
              !collapsed && "rotate-90",
            )}
            strokeWidth={1.5}
          />
        )}
        <Brain
          className="size-3.5 shrink-0 text-[var(--tone-agent)]"
          strokeWidth={1.5}
        />
        <span
          className={cn(
            "shrink-0 text-[12.5px] font-medium text-[var(--fg)]",
            data.isRunning && "shimmer-text",
          )}
        >
          {titleLabel}
        </span>
        {collapsedPreview && (
          <span className="min-w-0 truncate text-[12px] text-[var(--fg-subtle)]">
            · {collapsedPreview}
          </span>
        )}
      </div>

      <div className="flex shrink-0 items-center gap-1.5">
        {scopeLabel && (
          <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium text-[var(--fg-muted)]">
            {scopeLabel}
          </span>
        )}
      </div>
    </>
  );

  return (
    <div className="overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--code-bg)]">
      <div
        className={cn(
          "flex h-7 items-center justify-between gap-2 px-2.5 text-[11.5px] text-[var(--fg-subtle)]",
          !collapsed && data.items.length > 0 && "border-b border-[var(--border)]",
        )}
      >
        {onToggleCollapse ? (
          <button
            type="button"
            onClick={onToggleCollapse}
            aria-expanded={!collapsed}
            className="flex h-full min-w-0 flex-1 cursor-pointer items-center justify-between gap-2 text-left transition-colors duration-[120ms] hover:text-[var(--fg)]"
          >
            {headerContent}
          </button>
        ) : (
          <div className="flex min-w-0 flex-1 items-center justify-between gap-2">
            {headerContent}
          </div>
        )}

        {(onToggleRaw || textToCopy) && (
          <div className="flex shrink-0 items-center gap-1">
            {onToggleRaw && (
              <button
                type="button"
                onClick={onToggleRaw}
                className="inline-flex h-6 shrink-0 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <Code2 className="size-3" strokeWidth={1.5} />
                <span>{t("stream.viewRaw")}</span>
              </button>
            )}
            {textToCopy && (
              <button
                type="button"
                onClick={handleCopy}
                aria-label={copied ? t("code.copied") : t("code.copy")}
                className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                {copied ? (
                  <Check className="size-3 text-[var(--success)]" strokeWidth={2} />
                ) : (
                  <Copy className="size-3" strokeWidth={1.5} />
                )}
                <span>{copied ? t("code.copied") : t("code.copy")}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {data.items.length > 0 && (
        <div
          className="ui-disclosure"
          data-open={!collapsed ? "true" : "false"}
          inert={collapsed || undefined}
        >
          <div className="ui-disclosure-inner">
            {bodyDisclosure.mounted && (
              <div>
                <ul>
                  {primaryItems.map((item, idx) =>
                    renderItemRow(item, idx, idx > 0),
                  )}
                </ul>

                {hiddenCount > 0 && (
                  <>
                    <div
                      className="ui-disclosure"
                      data-open={showAllItems ? "true" : "false"}
                      inert={!showAllItems || undefined}
                    >
                      <div className="ui-disclosure-inner">
                        {extraDisclosure.mounted && (
                          <ul>
                            {extraItems.map((item, idx) =>
                              renderItemRow(item, DEFAULT_VISIBLE_ITEMS + idx, true),
                            )}
                          </ul>
                        )}
                      </div>
                    </div>

                    <div className="border-t border-[var(--border)] px-3 py-1">
                      <button
                        type="button"
                        onClick={() => setShowAllItems((v) => !v)}
                        className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
                      >
                        {showAllItems
                          ? t("stream.memoryRetain.collapseItems")
                          : t("stream.memoryRetain.showMoreItems", {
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
      )}
    </div>
  );
});
