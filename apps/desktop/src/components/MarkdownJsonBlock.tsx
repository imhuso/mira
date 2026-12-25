import { copyText } from "../lib/clipboard.ts";
import {
  Braces,
  Check,
  ChevronRight,
  Code2,
  Copy,
  ListTree,
} from "lucide-react";
import { memo, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../lib/cn.ts";
import { useDisclosurePresence } from "../lib/use-ui-motion.ts";
import { IconButton } from "./ui/icon-button.tsx";
import {
  SegmentedControl,
  type SegmentedOption,
} from "./ui/segmented-control.tsx";

type JsonViewMode = "tree" | "code";

const MAX_JSON_TREE_CHARS = 200_000;
const MIN_JSON_TREE_LINES = 4;

/**
 * Parses a JSON block if it is a structured object/array large enough to benefit
 * from an interactive collapsible tree, while staying under the size ceiling.
 */
export function tryParseStructuredJson(source: string): unknown | null {
  if (source.length < 40 || source.length > MAX_JSON_TREE_CHARS) return null;
  if (source.split("\n").length < MIN_JSON_TREE_LINES) return null;
  const trimmed = source.trim();
  if (
    !(trimmed.startsWith("{") && trimmed.endsWith("}")) &&
    !(trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed !== null && typeof parsed === "object") {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

interface JsonNodeProps {
  readonly label?: string;
  readonly value: unknown;
  readonly depth: number;
  readonly isLast: boolean;
}

const JsonNode = memo(function JsonNode({
  label,
  value,
  depth,
  isLast,
}: JsonNodeProps) {
  const isArray = Array.isArray(value);
  const isObj = value !== null && typeof value === "object";
  const [expanded, setExpanded] = useState(depth < 2);
  const childrenPresence = useDisclosurePresence(expanded);
  const comma = isLast ? "" : ",";

  if (!isObj) {
    return (
      <div className="flex min-w-0 items-baseline leading-[20px]">
        <span className="inline-block w-4 shrink-0" />
        {label !== undefined && (
          <>
            <span className="shrink-0 text-[var(--cm-property)]">
              &quot;{label}&quot;
            </span>
            <span className="mr-1.5 text-[var(--cm-punctuation)]">:</span>
          </>
        )}
        <JsonPrimitive value={value} />
        {comma && <span className="text-[var(--cm-punctuation)]">{comma}</span>}
      </div>
    );
  }

  const entries = isArray
    ? (value as readonly unknown[]).map((v, i) => [String(i), v] as const)
    : Object.entries(value as Record<string, unknown>);
  const openBracket = isArray ? "[" : "{";
  const closeBracket = isArray ? "]" : "}";
  const count = entries.length;

  if (count === 0) {
    return (
      <div className="flex min-w-0 items-baseline leading-[20px]">
        <span className="inline-block w-4 shrink-0" />
        {label !== undefined && (
          <>
            <span className="shrink-0 text-[var(--cm-property)]">
              &quot;{label}&quot;
            </span>
            <span className="mr-1.5 text-[var(--cm-punctuation)]">:</span>
          </>
        )}
        <span className="text-[var(--cm-punctuation)]">
          {openBracket}
          {closeBracket}
          {comma}
        </span>
      </div>
    );
  }

  return (
    <div>
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        aria-expanded={expanded}
        className="flex w-full cursor-pointer items-baseline rounded px-0.5 text-left leading-[20px] transition-colors duration-[120ms] hover:bg-[var(--hover)]"
      >
        <ChevronRight
          className={cn(
            "mr-0.5 size-3 shrink-0 translate-y-[1.5px] text-[var(--fg-subtle)] transition-transform duration-[120ms]",
            expanded && "rotate-90",
          )}
          strokeWidth={1.75}
        />
        {label !== undefined && (
          <>
            <span className="shrink-0 text-[var(--cm-property)]">
              &quot;{label}&quot;
            </span>
            <span className="mr-1.5 text-[var(--cm-punctuation)]">:</span>
          </>
        )}
        <span className="text-[var(--cm-punctuation)]">{openBracket}</span>
        {!expanded && (
          <>
            <span className="mx-1.5 text-[11px] text-[var(--fg-subtle)] tabular-nums">
              {count}
            </span>
            <span className="text-[var(--cm-punctuation)]">
              {closeBracket}
              {comma}
            </span>
          </>
        )}
      </button>

      <div
        className="ui-disclosure"
        data-open={expanded ? "true" : "false"}
        inert={!expanded || undefined}
      >
        <div className="ui-disclosure-inner">
          {childrenPresence.mounted && (
            <div className="ml-[7px] border-l border-[var(--border)] pl-3">
              {entries.map(([k, v], idx) => (
                <JsonNode
                  key={k}
                  label={isArray ? undefined : k}
                  value={v}
                  depth={depth + 1}
                  isLast={idx === count - 1}
                />
              ))}
              <div className="leading-[20px] text-[var(--cm-punctuation)]">
                {closeBracket}
                {comma}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

function JsonPrimitive({ value }: { readonly value: unknown }) {
  if (typeof value === "string") {
    return (
      <span className="break-all text-[var(--cm-string)]">
        {JSON.stringify(value)}
      </span>
    );
  }
  if (typeof value === "number") {
    return (
      <span className="text-[var(--cm-constant)] tabular-nums">
        {String(value)}
      </span>
    );
  }
  if (typeof value === "boolean") {
    return <span className="text-[var(--cm-keyword)]">{String(value)}</span>;
  }
  return <span className="text-[var(--fg-subtle)]">null</span>;
}

export interface MarkdownJsonBlockProps {
  readonly source: string;
  readonly parsed: unknown;
}

export const MarkdownJsonBlock = memo(function MarkdownJsonBlock({
  source,
  parsed,
}: MarkdownJsonBlockProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<JsonViewMode>("tree");
  const [copied, setCopied] = useState(false);

  const summaryCount = useMemo(() => {
    if (Array.isArray(parsed)) return parsed.length;
    if (parsed && typeof parsed === "object") {
      return Object.keys(parsed as Record<string, unknown>).length;
    }
    return 0;
  }, [parsed]);

  const viewOptions = useMemo<readonly SegmentedOption<JsonViewMode>[]>(
    () => [
      {
        value: "tree",
        label: t("markdown.json.tree"),
        icon: <ListTree strokeWidth={1.5} />,
      },
      {
        value: "code",
        label: t("markdown.svg.code"),
        icon: <Code2 strokeWidth={1.5} />,
      },
    ],
    [t],
  );

  const copySource = () => {
    void copyText(source).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };

  return (
    <div className="my-2.5 overflow-hidden rounded-xl border border-[var(--border)] bg-[var(--code-bg)]">
      <div className="flex h-8.5 items-center justify-between gap-2 border-b border-[var(--border)] px-3 select-none">
        <div className="flex min-w-0 items-center gap-1.5 text-[11px] text-[var(--fg-subtle)]">
          <Braces className="size-3.5 shrink-0" strokeWidth={1.5} />
          <span className="font-mono text-[11px] tracking-tight">json</span>
          <span className="text-[var(--border-strong)]">·</span>
          <span className="font-mono text-[10.5px] tabular-nums">
            {Array.isArray(parsed)
              ? t("markdown.json.items", { count: summaryCount })
              : t("markdown.json.keys", { count: summaryCount })}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          <SegmentedControl
            size="sm"
            value={view}
            onValueChange={setView}
            options={viewOptions}
            ariaLabel={t("markdown.json.viewSwitchAria")}
          />
          <IconButton
            small
            label={copied ? t("code.copied") : t("code.copy")}
            onClick={copySource}
          >
            {copied ? (
              <Check className="size-3.5 text-[var(--success)]" strokeWidth={2} />
            ) : (
              <Copy className="size-3.5" strokeWidth={1.5} />
            )}
          </IconButton>
        </div>
      </div>

      {view === "tree" ? (
        <div className="ui-fade-in overflow-x-auto px-3 py-2.5 font-mono text-[12.5px]">
          <JsonNode value={parsed} depth={0} isLast />
        </div>
      ) : (
        <pre className="ui-fade-in overflow-x-auto py-2.5 text-[12.5px] leading-[19px] whitespace-pre">
          <code className="block px-3.5 font-mono text-[var(--fg)]">
            {source}
          </code>
        </pre>
      )}
    </div>
  );
});
