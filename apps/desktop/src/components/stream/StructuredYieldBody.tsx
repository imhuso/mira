import { AlertTriangle, ChevronRight, OctagonAlert } from "lucide-react";
import { memo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import { parseInlineCodeFileRef, prefetchWorkspaceFile, requestOpenFile } from "../../lib/diff-parser.ts";
import type { ParsedReportBody } from "../../lib/inbox-report-format.ts";
import {
  formatFieldLabel,
  formatFieldValue,
  type ReportTruncation,
  type StructuredField,
} from "../../lib/report-fields.ts";
import { useAgentHubStore } from "../../store/agent-hub-store.ts";
import { InlineRichText } from "../InlineRichText.tsx";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { Tooltip } from "../ui/tooltip.tsx";

/** Lets file chips inside rendered Markdown wrap instead of running past the card edge. */
const WRAP_FILE_CHIPS =
  "[&_.mira-file-chip]:max-w-full [&_.mira-file-chip>span]:min-w-0 [&_.mira-file-chip>span]:break-words";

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
          className="mira-file-chip max-w-full text-left"
        >
          <FileTypeIcon
            path={bareFile.path}
            className="size-[13.5px] shrink-0 translate-y-[1.5px] self-baseline"
          />
          <span className="min-w-0 [overflow-wrap:anywhere]">{trimmed}</span>
        </button>
      </Tooltip>
    );
  }
  return <InlineRichText text={text} />;
}

function NestedFields({
  entries,
}: {
  readonly entries: readonly (readonly StructuredField[])[];
}) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);

  return (
    <div>
      <button
        type="button"
        onClick={() => setOpen((v) => !v)}
        aria-expanded={open}
        className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-[5px] text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
      >
        <span>{t("stream.inboxReport.showEntries", { count: entries.length })}</span>
        <ChevronRight
          className={cn(
            "size-3 shrink-0 transition-transform duration-[160ms] ease-[var(--ease)]",
            open && "rotate-90",
          )}
          strokeWidth={1.5}
        />
      </button>
      <div className="ui-disclosure" data-open={open ? "true" : "false"} inert={!open || undefined}>
        <div className="ui-disclosure-inner">
          <div className="divide-y divide-[var(--border)]">
            {entries.map((fields, idx) => (
              <FieldList key={idx} fields={fields} className="py-1.5" />
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function FieldContent({ field }: { readonly field: StructuredField }) {
  const { t } = useTranslation();
  const roleLabels = useAgentHubStore((s) => s.roleLabels);
  const show = (value: string) => formatFieldValue(field.key, value, t, roleLabels);

  return (
    <>
      {field.items ? (
        <ul className="list-disc space-y-0.5 pl-4">
          {field.items.map((item, idx) => (
            <li key={`${field.key}-${idx}`}>
              <StructuredFieldItemText text={show(item)} />
            </li>
          ))}
        </ul>
      ) : (
        field.value && (
          <span className="whitespace-pre-wrap">
            <StructuredFieldItemText text={show(field.value)} />
          </span>
        )
      )}
      {field.nested && <NestedFields entries={field.nested} />}
      {field.omitted !== undefined && (
        <p className="text-[11.5px] text-[var(--fg-subtle)]">
          {t("stream.inboxReport.omittedEntries", { count: field.omitted })}
        </p>
      )}
    </>
  );
}

function FieldList({
  fields,
  className,
}: {
  readonly fields: readonly StructuredField[];
  readonly className?: string;
}) {
  const { t } = useTranslation();
  return (
    <dl className={cn("space-y-1.5 text-[12px] leading-[18px]", className)}>
      {fields.map((field) => (
        <div
          key={field.key}
          className="grid grid-cols-[minmax(64px,auto)_minmax(0,1fr)] items-baseline gap-x-2.5"
        >
          <dt className="text-[11.5px] font-medium text-[var(--fg-subtle)]">
            {formatFieldLabel(field.key, t)}
          </dt>
          <dd className="min-w-0 text-[var(--fg-muted)] [overflow-wrap:anywhere]">
            <FieldContent field={field} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

/** States that content was cut and, when the source session is known, links to all of it. */
export function ReportTruncationNote({
  truncation,
  onOpen,
  className,
}: {
  readonly truncation: ReportTruncation;
  readonly onOpen?: () => void;
  readonly className?: string;
}) {
  const { t, i18n } = useTranslation();
  const { originalChars } = truncation;
  return (
    <span className={cn("text-[11px] text-[var(--fg-subtle)]", className)}>
      {originalChars === undefined
        ? t("stream.inboxReport.truncatedHint")
        : t("stream.inboxReport.truncatedWithLength", {
            chars: originalChars.toLocaleString(i18n.language),
          })}
      {onOpen && (
        <>
          {" · "}
          <button
            type="button"
            onClick={onOpen}
            className="cursor-pointer font-medium text-[var(--fg-muted)] underline-offset-2 transition-colors duration-[120ms] hover:text-[var(--fg)] hover:underline"
          >
            {t("stream.inboxReport.openFullResult")}
          </button>
        </>
      )}
    </span>
  );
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
  const { t } = useTranslation();

  if (parsed.kind === "markdown" && parsed.content) {
    return (
      <div
        className={cn("text-[12.5px] leading-[19px] text-[var(--fg)]", WRAP_FILE_CHIPS, className)}
      >
        <MarkdownContent content={parsed.content} enableShellActions />
      </div>
    );
  }
  if (
    parsed.kind === "markdown" ||
    (!parsed.primaryText && parsed.fields.length === 0 && !parsed.extraMarkdown)
  ) {
    return (
      <p className={cn("text-[12px] text-[var(--fg-subtle)]", className)}>
        {t("stream.inboxReport.emptyBody")}
      </p>
    );
  }

  const calloutFields = parsed.fields.filter(
    (f) => f.tone === "warning" || f.tone === "danger",
  );
  const regularFields = parsed.fields.filter(
    (f) => f.tone !== "warning" && f.tone !== "danger",
  );

  return (
    <div className={cn("space-y-2", WRAP_FILE_CHIPS, className)}>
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
              <span>{formatFieldLabel(field.key, t)}</span>
            </div>
            <div className="text-[var(--fg)] [overflow-wrap:anywhere]">
              <FieldContent field={field} />
            </div>
          </div>
        );
      })}

      {regularFields.length > 0 && (
        <FieldList
          fields={regularFields}
          className={cn(
            (parsed.primaryText || calloutFields.length > 0) &&
              "border-t border-[var(--border)] pt-2",
          )}
        />
      )}

      {parsed.extraMarkdown && (
        <div className="border-t border-[var(--border)] pt-2 text-[12px] text-[var(--fg-muted)]">
          <MarkdownContent content={parsed.extraMarkdown} enableShellActions />
        </div>
      )}
    </div>
  );
});
