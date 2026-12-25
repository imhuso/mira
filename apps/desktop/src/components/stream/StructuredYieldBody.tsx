import { AlertTriangle, OctagonAlert } from "lucide-react";
import { memo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { parseInlineCodeFileRef, prefetchWorkspaceFile, requestOpenFile } from "../../lib/diff-parser.ts";
import {
  formatHumanFieldLabel,
  type ParsedReportBody,
} from "../../lib/inbox-report-format.ts";
import { InlineRichText } from "../InlineRichText.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

function StructuredFieldItemText({ text }: { readonly text: string }) {
  const trimmed = text.trim();
  const bareFile = parseInlineCodeFileRef(trimmed);
  if (bareFile) {
    return (
      <Tooltip content={bareFile.path} side="top">
        <button
          type="button"
          onPointerEnter={() => prefetchWorkspaceFile(bareFile.path)}
          onClick={() => requestOpenFile(bareFile)}
          className="mira-file-chip"
        >
          <FileTypeIcon
            path={bareFile.path}
            className="size-[13.5px] translate-y-[1.5px] self-baseline"
          />
          <span>{trimmed}</span>
        </button>
      </Tooltip>
    );
  }
  return <InlineRichText text={text} />;
}

/**
 * Shared human-friendly renderer for subagent yield outputs and inbox reports.
 * Unwraps structured JSON into natural prose + labeled sections (with semantic
 * callouts for blockers/warnings/errors) instead of exposing raw JSON blocks.
 */
export const StructuredYieldBody = memo(function StructuredYieldBody({
  parsed,
  className,
}: {
  readonly parsed: ParsedReportBody;
  readonly className?: string;
}) {
  const { i18n } = useTranslation();
  const isZh = (i18n.language || "").toLowerCase().startsWith("zh");

  if (parsed.kind === "markdown") {
    if (!parsed.content) return null;
    return (
      <div className={cn("text-[12.5px] leading-[19px] text-[var(--fg)]", className)}>
        <MarkdownContent content={parsed.content} enableShellActions />
      </div>
    );
  }

  const calloutFields = parsed.fields.filter(
    (f) => f.tone === "warning" || f.tone === "danger",
  );
  const regularFields = parsed.fields.filter(
    (f) => f.tone !== "warning" && f.tone !== "danger",
  );

  return (
    <div className={cn("space-y-2", className)}>
      {parsed.primaryText && (
        <div className="text-[12.5px] leading-[19px] text-[var(--fg)]">
          <MarkdownContent content={parsed.primaryText} enableShellActions />
        </div>
      )}

      {calloutFields.map((field) => {
        const isDanger = field.tone === "danger";
        const colorVar = isDanger ? "var(--danger)" : "var(--warning)";
        const Icon = isDanger ? OctagonAlert : AlertTriangle;
        return (
          <div
            key={field.key}
            style={{
              background: `color-mix(in srgb, ${colorVar} 6%, transparent)`,
              borderColor: `color-mix(in srgb, ${colorVar} 16%, transparent)`,
            }}
            className="rounded-[8px] border px-2.5 py-1.5 text-[12px] leading-[18px]"
          >
            <div
              className="mb-0.5 flex items-center gap-1.5 text-[11.5px] font-medium"
              style={{ color: colorVar }}
            >
              <Icon className="size-3 shrink-0" strokeWidth={1.75} />
              <span>{formatHumanFieldLabel(field.key, isZh)}</span>
            </div>
            {field.items ? (
              <ul className="list-disc space-y-0.5 pl-4 text-[var(--fg)]">
                {field.items.map((item, idx) => (
                  <li key={`${field.key}-${idx}`} className="break-words">
                    {item}
                  </li>
                ))}
              </ul>
            ) : (
              <p className="whitespace-pre-wrap break-words text-[var(--fg)]">
                {field.value}
              </p>
            )}
          </div>
        );
      })}

      {regularFields.length > 0 && (
        <dl className="space-y-1.5 border-t border-[var(--border)] pt-2 text-[12px] leading-[18px]">
          {regularFields.map((field) => (
            <div
              key={field.key}
              className="grid grid-cols-[minmax(64px,auto)_1fr] items-baseline gap-x-2.5"
            >
              <dt className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
                {formatHumanFieldLabel(field.key, isZh)}
              </dt>
              <dd className="min-w-0 break-words text-[var(--fg-muted)]">
                {field.items ? (
                  <ul className="list-disc space-y-0.5 pl-4">
                    {field.items.map((item, idx) => (
                      <li key={`${field.key}-${idx}`}>
                        <StructuredFieldItemText text={item} />
                      </li>
                    ))}
                  </ul>
                ) : (
                  <span className="whitespace-pre-wrap">
                    <StructuredFieldItemText text={field.value} />
                  </span>
                )}
              </dd>
            </div>
          ))}
        </dl>
      )}

      {parsed.extraMarkdown && (
        <div className="border-t border-[var(--border)] pt-2 text-[12px] text-[var(--fg-muted)]">
          <MarkdownContent content={parsed.extraMarkdown} enableShellActions />
        </div>
      )}
    </div>
  );
});
