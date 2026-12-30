import type { Decision } from "@mira/runtime-api";
import { Bot, ExternalLink, MessageSquareReply, MoreHorizontal, ShieldAlert } from "lucide-react";
import { type KeyboardEvent, memo, useId, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import {
  approvalOptions,
  approvalRequiresClick,
  approvalSites,
  type DecisionSurface,
  intentKeyForKind,
  type MergeApprovalDetail,
  parseApprovalInfo,
  parseMergeApprovalDetail,
  stripApprovalEffects,
} from "../../lib/approval-display.ts";
import { cn } from "../../lib/cn.ts";
import { formatKeybindingDisplay } from "../../lib/keybindings.ts";
import { requestOpenFile } from "../../lib/diff-parser.ts";
import { shortenWorkspacePath } from "../../lib/tool-display.ts";
import { resolveToolPresentation } from "../../lib/tool-presentation.ts";
import type { ApprovalItem } from "../../store/session-store.ts";
import { useToolMetadataStore } from "../../store/tool-metadata-store.ts";
import { Button } from "../ui/button.tsx";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../ui/dropdown-menu.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { Kbd } from "../ui/tooltip.tsx";
import { ToolKindIcon, toolKindColorVar } from "./ToolKindIcon.tsx";

const MAX_PREVIEW_PATCH_LINES = 24;

const CARD_FRAME_CLASS =
  "overflow-hidden rounded-[16px] border border-[var(--border-strong)] bg-[var(--surface-raised)] shadow-[var(--shadow-composer)]";

export type { ApprovalItem };

export interface ApprovalCardProps {
  readonly item: ApprovalItem;
  readonly cwd?: string;
  readonly surface?: DecisionSurface;
  readonly queueIndex?: number;
  readonly queueTotal?: number;
  readonly onDecide: (item: ApprovalItem, decision: Decision) => void;
}

const ToolApprovalCard = memo(function ToolApprovalCard({
  item,
  cwd,
  surface = "docked",
  queueIndex = 1,
  queueTotal = 1,
  onDecide,
}: ApprovalCardProps) {
  const { t, i18n } = useTranslation();
  const toolRegistry = useToolMetadataStore((s) => s.byName);
  const [replyOpen, setReplyOpen] = useState(false);
  const [reasonDraft, setReasonDraft] = useState("");
  const [showAllPatch, setShowAllPatch] = useState(false);
  const reasonInputRef = useRef<HTMLInputElement>(null);
  // Set when the menu opens the note input, which then keeps focus.
  const keepInputFocusRef = useRef(false);
  const hintId = useId();

  const info = useMemo(
    () => parseApprovalInfo(item.action, item.detail, cwd),
    [item.action, item.detail, cwd],
  );
  const rawInput = useMemo(() => {
    if (item.detail && typeof item.detail === "object" && !Array.isArray(item.detail)) {
      const rec = item.detail as Record<string, unknown>;
      if ("input" in rec) return rec.input;
    }
    return stripApprovalEffects(item.detail);
  }, [item.detail]);
  const presentation = useMemo(
    () =>
      resolveToolPresentation(info.rawToolName, rawInput, {
        locale: i18n.language,
        t,
        cwd,
        registry: toolRegistry,
      }),
    [info.rawToolName, rawInput, i18n.language, t, cwd, toolRegistry],
  );

  // Resolved approvals disappear immediately — the executed tool itself lives cleanly inside ToolGroup.
  if (item.status !== "pending") {
    return null;
  }

  const toolLabel = presentation.serverName
    ? `${presentation.serverName} · ${presentation.title}`
    : presentation.title;
  const intentTitle = t(intentKeyForKind(info.classified.kind), {
    name: toolLabel,
  });
  const detailRec =
    item.detail && typeof item.detail === "object" && !Array.isArray(item.detail)
      ? (item.detail as Record<string, unknown>)
      : undefined;
  const sourceAgentName =
    typeof detailRec?.sourceAgentName === "string"
      ? detailRec.sourceAgentName
      : undefined;
  const sourceAgentRole =
    typeof detailRec?.sourceAgentRole === "string"
      ? detailRec.sourceAgentRole
      : undefined;

  const patchLines = info.editInfo?.lines ?? [];
  const isPatchTruncated = !showAllPatch && patchLines.length > MAX_PREVIEW_PATCH_LINES;
  const visiblePatch = isPatchTruncated ? patchLines.slice(0, MAX_PREVIEW_PATCH_LINES) : patchLines;

  const submitReasonDeny = () => {
    const trimmed = reasonDraft.trim();
    onDecide(item, {
      kind: "deny",
      ...(trimmed ? { reason: trimmed } : {}),
    });
  };

  const handleReasonKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      e.stopPropagation();
      submitReasonDeny();
    } else if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setReplyOpen(false);
    }
  };

  const toggleReasonInput = () => {
    setReplyOpen((prev) => {
      const next = !prev;
      if (next) {
        requestAnimationFrame(() => reasonInputRef.current?.focus());
      }
      return next;
    });
  };

  const iconTintVar =
    info.risk === "high"
      ? "var(--danger)"
      : info.risk === "sensitive"
        ? "var(--warning)"
        : toolKindColorVar(info.classified.kind);
  // Shortcuts only reach the docked card, and never allow what needs a click.
  const allowByShortcut = surface === "docked" && !approvalRequiresClick(item);
  const options = approvalOptions(item.detail);
  const sites = approvalSites(item.detail);
  // A card for several sites lists them all, instead of the request that happened to come first.
  const mergedSites = sites.length > 1;
  const hints = {
    once: t(`approval.effect.once.${options.grant}`, { name: toolLabel }),
    // A forwarded request is granted to the sub-agent's session, not this one.
    session: t(`approval.effect.${sourceAgentName ? "agentSession" : "session"}`, {
      name: toolLabel,
    }),
    always: t("approval.effect.always"),
    deny: t(`approval.effect.deny.${options.grant}`, { name: toolLabel }),
    instruct: t("approval.effect.instruct"),
  };
  /** Hover text and screen-reader description; the menu shows the same text for touch. */
  const describe = (key: keyof typeof hints) => ({
    title: hints[key],
    "aria-describedby": `${hintId}-${key}`,
  });

  return (
    <div
      role="region"
      aria-label={intentTitle}
      style={
        info.risk === "high"
          ? {
              borderColor: "color-mix(in srgb, var(--danger) 36%, var(--border-strong))",
            }
          : info.risk === "sensitive"
            ? {
                borderColor: "color-mix(in srgb, var(--warning) 36%, var(--border-strong))",
              }
            : undefined
      }
      className={surface === "sheet" ? "shrink-0" : CARD_FRAME_CLASS}
    >
      {/* Header: compact, single-line, zero clutter */}
      <div className="flex items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            style={{
              background: `color-mix(in srgb, ${iconTintVar} 10%, transparent)`,
            }}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-[7px]"
          >
            {info.risk === "high" ? (
              <ShieldAlert className="size-3.5 text-[var(--danger)]" strokeWidth={1.65} />
            ) : info.risk === "sensitive" ? (
              <ShieldAlert className="size-3.5 text-[var(--warning)]" strokeWidth={1.65} />
            ) : (
              <ToolKindIcon kind={info.classified.kind} className="size-3.5" />
            )}
          </span>

          <span className="shrink-0 text-[13px] font-medium tracking-[-0.012em] text-[var(--fg)]">
            {intentTitle}
          </span>

          {sourceAgentName && (
            <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[5px] bg-[color-mix(in_srgb,var(--tone-agent)_12%,transparent)] px-1.5 text-[10.5px] font-medium text-[var(--fg)]">
              <Bot className="size-3 shrink-0 text-[var(--tone-agent)]" strokeWidth={1.5} />
              <span>{sourceAgentName}</span>
              {sourceAgentRole && (
                <span className="text-[10.5px] font-normal text-[var(--fg-muted)]">
                  {sourceAgentRole}
                </span>
              )}
            </span>
          )}

          {info.target && !info.bashCommand && !info.editInfo && (
            <span className="min-w-0 truncate font-mono text-[12px] text-[var(--fg-muted)]">
              {info.target}
            </span>
          )}
        </div>

        {(queueTotal > 1 || info.risk !== "normal") && (
          <div className="flex shrink-0 items-center gap-1.5">
            {queueTotal > 1 && (
              <span className="inline-flex h-[18px] items-center rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] font-medium text-[var(--fg-subtle)] tabular-nums">
                {queueIndex}/{queueTotal}
              </span>
            )}

            {info.risk === "high" ? (
              <span
                style={{
                  background: "color-mix(in srgb, var(--danger) 10%, transparent)",
                }}
                className="inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--danger)]"
              >
                {t("approval.riskHigh")}
              </span>
            ) : info.risk === "sensitive" ? (
              <span
                style={{
                  background: "color-mix(in srgb, var(--warning) 10%, transparent)",
                }}
                className="inline-flex h-[18px] items-center rounded-[5px] px-1.5 text-[10.5px] font-medium text-[var(--warning)]"
              >
                {t("approval.riskSensitive")}
              </span>
            ) : null}
          </div>
        )}
      </div>

      {/* Preview body: flat edge-to-edge bands separated by hairline dividers (no box-in-box) */}
      {info.bashCommand && (
        <div className="border-t border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2">
          <code className="block max-h-28 overflow-auto whitespace-pre-wrap [overflow-wrap:anywhere] font-mono text-[12px] leading-[18.5px] text-[var(--fg)]">
            <span className="mr-1.5 text-[var(--fg-subtle)] select-none">$</span>
            {info.bashCommand}
          </code>
        </div>
      )}

      {info.editInfo && patchLines.length > 0 && (
        <div className="border-t border-[var(--border)] bg-[var(--code-bg)]">
          <div className="flex h-7 items-center justify-between gap-2 border-b border-[var(--border)] px-3.5 text-[11.5px] text-[var(--fg-subtle)]">
            <div className="flex min-w-0 items-center gap-2 font-mono">
              {info.editInfo.filePath && (
                <span className="truncate text-[var(--fg)]">
                  {shortenWorkspacePath(info.editInfo.filePath, cwd)}
                </span>
              )}
              <span className="shrink-0 tabular-nums">
                {info.editInfo.additions > 0 && (
                  <span className="mr-1.5 text-[var(--success)]">+{info.editInfo.additions}</span>
                )}
                {info.editInfo.deletions > 0 && (
                  <span className="text-[var(--danger)]">−{info.editInfo.deletions}</span>
                )}
              </span>
            </div>
            {info.editInfo.filePath && surface !== "sheet" && (
              <button
                type="button"
                onClick={() => requestOpenFile(info.editInfo!.filePath!)}
                className="inline-flex h-5.5 shrink-0 cursor-pointer items-center gap-1 rounded-[5px] px-1.5 text-[11px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)]"
              >
                <span>{t("stream.openFile", { path: "" }).trim()}</span>
                <ExternalLink className="size-3" strokeWidth={1.5} />
              </button>
            )}
          </div>

          <div className="max-h-44 overflow-auto py-1 font-mono text-[12px] leading-[18.5px]">
            {visiblePatch.map((line, idx) => {
              if (line.kind === "skip") {
                return (
                  <div
                    key={idx}
                    className="bg-[var(--surface)] px-3.5 py-0.5 text-[11px] text-[var(--fg-subtle)] select-none"
                  >
                    {line.content}
                  </div>
                );
              }
              const isAdd = line.kind === "add";
              const isDel = line.kind === "del";
              return (
                <div
                  key={idx}
                  style={
                    isAdd
                      ? {
                          background: "color-mix(in srgb, var(--success) 10%, transparent)",
                        }
                      : isDel
                        ? {
                            background: "color-mix(in srgb, var(--danger) 10%, transparent)",
                          }
                        : undefined
                  }
                  className="flex items-stretch px-3"
                >
                  <span
                    className={cn(
                      "w-4 shrink-0 select-none",
                      isAdd
                        ? "text-[var(--success)]"
                        : isDel
                          ? "text-[var(--danger)]"
                          : "text-[var(--fg-subtle)]",
                    )}
                  >
                    {isAdd ? "+" : isDel ? "−" : " "}
                  </span>
                  <span className="whitespace-pre pr-3 text-[var(--fg)]">{line.content}</span>
                </div>
              );
            })}
          </div>

          {isPatchTruncated && (
            <div className="border-t border-[var(--border)] px-3.5 py-1">
              <button
                type="button"
                onClick={() => setShowAllPatch(true)}
                className="cursor-pointer text-[11.5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
              >
                {t("stream.showAllLines", { count: patchLines.length })}
              </button>
            </div>
          )}
        </div>
      )}

      {mergedSites && (
        <ul className="max-h-40 overflow-auto border-t border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2 font-mono text-[12px] leading-[18.5px] text-[var(--fg)]">
          {sites.map((site) => (
            <li key={site} className="[overflow-wrap:anywhere]">
              {site}
            </li>
          ))}
        </ul>
      )}

      {!mergedSites && presentation.args.length > 0 && (
        <div className="flex flex-wrap gap-x-3.5 gap-y-1 border-t border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2 text-[12px]">
          {presentation.args.map((arg) => (
            <span key={arg.key} className="inline-flex max-w-full items-baseline gap-1.5">
              <span className="shrink-0 font-sans text-[11.5px] text-[var(--fg-subtle)]">
                {arg.label}
              </span>
              <span
                className={cn(
                  "truncate text-[var(--fg-muted)]",
                  arg.monospace ? "font-mono text-[11.5px]" : "font-sans text-[12px]",
                )}
              >
                {arg.value}
              </span>
            </span>
          ))}
        </div>
      )}

      {!mergedSites && info.fallbackDetailText && (
        <pre className="max-h-28 overflow-auto border-t border-[var(--border)] bg-[var(--code-bg)] px-3.5 py-2 font-mono text-[12px] leading-[18.5px] text-[var(--fg-muted)]">
          {info.fallbackDetailText}
        </pre>
      )}

      {item.error && (
        <div className="border-t border-[var(--border)] px-3.5 py-2 text-[12px] text-[var(--danger)]">
          {item.error}
        </div>
      )}

      {/* Optional inline steering / rejection instruction input */}
      <div
        className="ui-disclosure"
        data-open={replyOpen ? "true" : "false"}
        inert={!replyOpen || undefined}
      >
        <div className="ui-disclosure-inner">
          <div className="flex items-center gap-2 border-t border-[var(--border)] px-3.5 py-2">
            <input
              ref={reasonInputRef}
              type="text"
              value={reasonDraft}
              data-has-draft={reasonDraft.trim() ? "true" : undefined}
              onChange={(e) => setReasonDraft(e.target.value)}
              onKeyDown={handleReasonKeyDown}
              disabled={item.submitting}
              placeholder={t("approval.reasonPlaceholder")}
              className="ui-input min-w-0 flex-1"
            />
            <Button
              variant="secondary"
              size="sm"
              className="touch-target"
              disabled={item.submitting}
              onClick={submitReasonDeny}
            >
              {t("approval.sendInstruction")}
            </Button>
          </div>
        </div>
      </div>

      {surface === "docked" && !allowByShortcut && <ClickRequiredNote />}

      {info.risk === "high" && options.session && (
        <p className="border-t border-[var(--border)] px-3.5 py-1.5 text-[11.5px] leading-4 text-[var(--fg-muted)]">
          {t("approval.allowSessionShort")}: {hints.session}
        </p>
      )}

      {(Object.keys(hints) as (keyof typeof hints)[]).map((key) => (
        <span key={key} id={`${hintId}-${key}`} className="sr-only">
          {hints[key]}
        </span>
      ))}

      {/* Clean unified action bar on the same card surface */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border)] px-3 py-2">
        <div className="flex items-center gap-0.5">
          <Button
            variant="ghost"
            size="sm"
            disabled={item.submitting}
            onClick={() => onDecide(item, { kind: "deny" })}
            className="touch-target px-2"
            {...describe("deny")}
          >
            <span>{t("approval.deny")}</span>
            {surface === "docked" && <Kbd className="ml-0.5 opacity-75">Esc</Kbd>}
          </Button>

          {options.instruct && (
            <Button
              variant="ghost"
              size="sm"
              disabled={item.submitting}
              aria-expanded={replyOpen}
              onClick={toggleReasonInput}
              className={cn(
                "touch-target px-2",
                replyOpen && "bg-[var(--selected)] text-[var(--fg)]",
              )}
              {...describe("instruct")}
            >
              <MessageSquareReply className="size-3.5" strokeWidth={1.5} />
              <span>{t("approval.instructInstead")}</span>
            </Button>
          )}
        </div>

        <div className="flex items-center gap-1.5">
          {options.session && (
            <Button
              variant="secondary"
              size="sm"
              disabled={item.submitting}
              className="touch-target"
              aria-label={t("approval.allowSession", { name: toolLabel })}
              onClick={() => onDecide(item, { kind: "allow", scope: "session" })}
              {...describe("session")}
            >
              <span>{t("approval.allowSessionShort")}</span>
              {allowByShortcut && <Kbd className="ml-0.5 opacity-75">{formatKeybindingDisplay("Shift+Enter")}</Kbd>}
            </Button>
          )}

          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <IconButton
                className="touch-target"
                disabled={item.submitting}
                label={t("approval.moreScopes")}
              >
                <MoreHorizontal className="size-4" strokeWidth={1.5} />
              </IconButton>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              sideOffset={4}
              className="w-72 max-w-[calc(100vw-24px)]"
              onCloseAutoFocus={(e) => {
                if (!keepInputFocusRef.current) return;
                keepInputFocusRef.current = false;
                e.preventDefault();
                reasonInputRef.current?.focus();
              }}
            >
              <ApprovalMenuItem
                // A browser site stays allowed for the rest of the session.
                label={t(options.grant === "site" ? "approval.allowSiteForNow" : "approval.allowOnce")}
                hint={hints.once}
                shortcut={allowByShortcut ? "Enter" : undefined}
                onSelect={() => onDecide(item, { kind: "allow", scope: "once" })}
              />
              {options.session && (
                <ApprovalMenuItem
                  label={t("approval.allowSession", { name: toolLabel })}
                  hint={hints.session}
                  shortcut={allowByShortcut ? "Shift+Enter" : undefined}
                  onSelect={() => onDecide(item, { kind: "allow", scope: "session" })}
                />
              )}
              {options.always && (
                <ApprovalMenuItem
                  label={t(mergedSites ? "approval.allowAlwaysSites" : "approval.allowAlways")}
                  hint={hints.always}
                  onSelect={() => onDecide(item, { kind: "allow", scope: "always" })}
                />
              )}
              <ApprovalMenuItem
                label={t("approval.deny")}
                hint={hints.deny}
                shortcut={surface === "docked" ? "Escape" : undefined}
                onSelect={() => onDecide(item, { kind: "deny" })}
              />
              {options.instruct && (
                <ApprovalMenuItem
                  label={t("approval.instructInstead")}
                  hint={hints.instruct}
                  onSelect={() => {
                    keepInputFocusRef.current = true;
                    setReplyOpen(true);
                  }}
                />
              )}
            </DropdownMenuContent>
          </DropdownMenu>

          <Button
            variant="brand"
            size="sm"
            disabled={item.submitting}
            onClick={() => onDecide(item, { kind: "allow", scope: "once" })}
            className="touch-target px-3"
            {...describe("once")}
          >
            <span>{t("approval.approve")}</span>
            {allowByShortcut && <Kbd className="ml-0.5 text-current opacity-80">{formatKeybindingDisplay("Enter")}</Kbd>}
          </Button>
        </div>
      </div>
    </div>
  );
});

function ApprovalMenuItem({
  label,
  hint,
  shortcut,
  onSelect,
}: {
  readonly label: string;
  readonly hint: string;
  readonly shortcut?: string;
  readonly onSelect: () => void;
}) {
  return (
    <DropdownMenuItem className="h-auto items-start py-1" onSelect={onSelect}>
      <span className="min-w-0 flex-1">
        <span className="block [overflow-wrap:anywhere]">{label}</span>
        <span className="block text-[11px] leading-[14px] text-[var(--fg-muted)]">{hint}</span>
      </span>
      {shortcut && (
        <span className="text-[11px] text-[var(--fg-subtle)]">
          {formatKeybindingDisplay(shortcut)}
        </span>
      )}
    </DropdownMenuItem>
  );
}

function ClickRequiredNote() {
  const { t } = useTranslation();
  return (
    <p className="border-t border-[var(--border)] px-3.5 py-1.5 text-[11.5px] leading-4 text-[var(--fg-muted)]">
      {t("approval.clickRequired")}
    </p>
  );
}

function MergeApprovalCard({
  item,
  merge,
  surface,
  queueIndex,
  queueTotal,
  onDecide,
}: {
  readonly item: ApprovalItem;
  readonly merge: MergeApprovalDetail;
  readonly surface: DecisionSurface;
  readonly queueIndex: number;
  readonly queueTotal: number;
  readonly onDecide: (item: ApprovalItem, decision: Decision) => void;
}) {
  const { t } = useTranslation();
  if (item.status !== "pending") return null;
  const title = t("approval.merge.title", { number: merge.prNumber });
  return (
    <div
      role="region"
      aria-label={title}
      style={{
        borderColor: "color-mix(in srgb, var(--warning) 36%, var(--border-strong))",
      }}
      className={surface === "sheet" ? "shrink-0" : CARD_FRAME_CLASS}
    >
      <div className="flex items-center justify-between gap-2.5 px-3.5 py-2.5">
        <div className="flex min-w-0 items-center gap-2">
          <span
            style={{ background: "color-mix(in srgb, var(--warning) 10%, transparent)" }}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-[7px]"
          >
            <ShieldAlert className="size-3.5 text-[var(--warning)]" strokeWidth={1.65} />
          </span>
          <span className="min-w-0 truncate text-[13px] font-medium tracking-[-0.012em] text-[var(--fg)]">
            {title}
          </span>
        </div>
        {queueTotal > 1 && (
          <span className="inline-flex h-[18px] shrink-0 items-center rounded-[5px] bg-[var(--surface)] px-1.5 font-mono text-[10.5px] font-medium text-[var(--fg-subtle)] tabular-nums">
            {queueIndex}/{queueTotal}
          </span>
        )}
      </div>

      <div className="space-y-2 border-t border-[var(--border)] px-3.5 py-2.5">
        {merge.summary && (
          <p className="text-[12.5px] leading-[1.5] text-[var(--fg-muted)] [overflow-wrap:anywhere]">
            {merge.summary}
          </p>
        )}
        {merge.rules.length > 0 && (
          <div>
            <div className="mb-1 text-[11.5px] text-[var(--fg-subtle)]">
              {t("approval.merge.reasonsTitle")}
            </div>
            <ul className="space-y-0.5">
              {merge.rules.map((rule) => (
                <li
                  key={rule}
                  className="text-[12.5px] leading-[1.5] text-[var(--fg)] [overflow-wrap:anywhere]"
                >
                  {rule}
                </li>
              ))}
            </ul>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11.5px] text-[var(--fg-subtle)]">
          {merge.htmlUrl && (
            <button
              type="button"
              onClick={() => void openExternalUrl(merge.htmlUrl!)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-[5px] text-[var(--fg-muted)] transition-colors duration-[120ms] hover:text-[var(--fg)]"
            >
              <span>{t("approval.merge.openPr", { number: merge.prNumber })}</span>
              <ExternalLink className="size-3" strokeWidth={1.5} />
            </button>
          )}
          <span className="font-mono">
            {t("approval.merge.commit", { sha: merge.headSha.slice(0, 7) })}
          </span>
        </div>
      </div>

      {item.error && (
        <div className="border-t border-[var(--border)] px-3.5 py-2 text-[12px] text-[var(--danger)]">
          {item.error}
        </div>
      )}

      {surface === "docked" && <ClickRequiredNote />}
      <div className="flex flex-wrap items-center justify-end gap-1.5 border-t border-[var(--border)] px-3 py-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={item.submitting}
          onClick={() => onDecide(item, { kind: "deny" })}
          className="touch-target px-2"
        >
          {t("approval.merge.deny")}
        </Button>
        <Button
          variant="brand"
          size="sm"
          disabled={item.submitting}
          onClick={() => onDecide(item, { kind: "allow", scope: "once" })}
          className="touch-target px-3"
        >
          {t("approval.merge.approve")}
        </Button>
      </div>
    </div>
  );
}

export const ApprovalCard = memo(function ApprovalCard(props: ApprovalCardProps) {
  const merge = useMemo(() => parseMergeApprovalDetail(props.item.detail), [props.item.detail]);
  if (merge) {
    return (
      <MergeApprovalCard
        item={props.item}
        merge={merge}
        surface={props.surface ?? "docked"}
        queueIndex={props.queueIndex ?? 1}
        queueTotal={props.queueTotal ?? 1}
        onDecide={props.onDecide}
      />
    );
  }
  return <ToolApprovalCard {...props} />;
});
