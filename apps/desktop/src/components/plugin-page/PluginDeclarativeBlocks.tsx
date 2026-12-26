import type {
  PluginAction,
  PluginCommentItem,
  PluginFormField,
  PluginListItem,
  PluginViewBlock,
} from "@mira/ui-api";
import { Check, ExternalLink, MessageSquare, RefreshCw } from "lucide-react";
import { useMemo, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import type { OpenFileRequest } from "../../lib/diff-parser.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { buildPluginActionBusyKey } from "../../store/plugin-apps-store.ts";
import { useProjectsStore } from "../../store/projects-store.ts";
import { MarkdownContent } from "../MarkdownContent.tsx";
import { ShellCommandBlock } from "../ShellCommandBlock.tsx";
import { Button } from "../ui/button.tsx";
import { IconButton } from "../ui/icon-button.tsx";
import { Select } from "../ui/select.tsx";
import { Switch } from "../ui/switch.tsx";
import {
  ActionButton,
  BadgePill,
  ItemStatusGlyph,
  PluginAppIcon,
  toneNoticeClass,
} from "./plugin-page-primitives.tsx";

function splitSectionTitle(raw: string): {
  readonly heading: string;
  readonly count: string | null;
} {
  const m = /^(.*?)\s*\((\d+)\)\s*$/.exec(raw.trim());
  if (!m) return { heading: raw, count: null };
  return { heading: m[1]!, count: m[2]! };
}

function commentAuthorInitial(author: string): string {
  const clean = author.replace(/^@+/, "").trim();
  const ch = clean.match(/[a-zA-Z0-9\u4e00-\u9fff]/)?.[0] ?? clean[0] ?? "?";
  return ch.toUpperCase();
}

export function itemHasDetail(item: PluginListItem): boolean {
  return Boolean(
    (item.detail && item.detail.length > 0) ||
      (item.detailActions && item.detailActions.length > 0),
  );
}

function DeclarativeFormBlock({
  block,
  busy,
  onSubmit,
}: {
  readonly block: Extract<PluginViewBlock, { type: "form" }>;
  readonly busy: boolean;
  readonly onSubmit: (actionId: string, values: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  const projects = useProjectsStore((s) => s.projects);
  const activeProjectId = useProjectsStore((s) => s.activeProjectId);
  const defaultWorkspacePath = useMemo(() => {
    const active = projects.find((p) => p.id === activeProjectId);
    return active?.path ?? projects[0]?.path ?? "";
  }, [projects, activeProjectId]);

  const [values, setValues] = useState<Record<string, unknown>>(() => {
    const init: Record<string, unknown> = {};
    for (const field of block.fields) {
      if (field.defaultValue !== undefined) {
        init[field.name] = field.defaultValue;
      } else if (field.kind === "boolean") {
        init[field.name] = false;
      } else if (field.kind === "workspace") {
        init[field.name] = defaultWorkspacePath;
      } else if (field.kind === "select" && field.options?.[0]) {
        init[field.name] = field.options[0].value;
      } else {
        init[field.name] = "";
      }
    }
    return init;
  });

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    onSubmit(block.submitActionId, values);
  };

  return (
    <form
      onSubmit={handleSubmit}
      className="rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] p-4"
    >
      {block.title && (
        <h3 className="text-[13px] font-medium tracking-[-0.01em] text-[var(--fg)]">
          {block.title}
        </h3>
      )}
      {block.description && (
        <p className="mt-0.5 text-[12px] text-[var(--fg-muted)]">
          {block.description}
        </p>
      )}
      <div className="mt-3 space-y-3">
        {block.fields.map((field: PluginFormField) => {
          const val = values[field.name];
          if (field.kind === "boolean") {
            return (
              <div
                key={field.name}
                className="flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <label className="text-[12.5px] font-medium text-[var(--fg)]">
                    {field.label}
                  </label>
                  {field.description && (
                    <p className="text-[11.5px] text-[var(--fg-subtle)]">
                      {field.description}
                    </p>
                  )}
                </div>
                <Switch
                  checked={Boolean(val)}
                  onCheckedChange={(checked) =>
                    setValues((prev) => ({ ...prev, [field.name]: checked }))
                  }
                />
              </div>
            );
          }
          if (field.kind === "textarea") {
            return (
              <div key={field.name} className="space-y-1">
                <label className="block text-[12px] font-medium text-[var(--fg-muted)]">
                  {field.label}
                  {field.required && (
                    <span className="ml-0.5 text-[var(--danger)]">*</span>
                  )}
                </label>
                <textarea
                  value={String(val ?? "")}
                  required={field.required}
                  placeholder={field.placeholder}
                  rows={3}
                  onChange={(e) =>
                    setValues((prev) => ({
                      ...prev,
                      [field.name]: e.target.value,
                    }))
                  }
                  className="ui-input w-full resize-y px-2.5 py-2 text-[12.5px]"
                />
                {field.description && (
                  <p className="text-[11.5px] text-[var(--fg-subtle)]">
                    {field.description}
                  </p>
                )}
              </div>
            );
          }
          if (field.kind === "select" || field.kind === "workspace") {
            const options =
              field.kind === "workspace"
                ? projects.map((p) => ({
                    value: p.path,
                    label: `${p.name} (${p.path})`,
                  }))
                : (field.options ?? []).map((o) => ({
                    value: o.value,
                    label: o.label,
                  }));
            return (
              <div key={field.name} className="space-y-1">
                <label className="block text-[12px] font-medium text-[var(--fg-muted)]">
                  {field.label}
                </label>
                <Select
                  value={String(val ?? "")}
                  align="start"
                  disabled={options.length === 0}
                  placeholder={
                    options.length === 0
                      ? t("pluginApps.noWorkspaces")
                      : undefined
                  }
                  options={options}
                  onValueChange={(next) =>
                    setValues((prev) => ({ ...prev, [field.name]: next }))
                  }
                  aria-label={field.label}
                  className="w-full"
                />
                {field.description && (
                  <p className="text-[11.5px] text-[var(--fg-subtle)]">
                    {field.description}
                  </p>
                )}
              </div>
            );
          }
          return (
            <div key={field.name} className="space-y-1">
              <label className="block text-[12px] font-medium text-[var(--fg-muted)]">
                {field.label}
                {field.required && (
                  <span className="ml-0.5 text-[var(--danger)]">*</span>
                )}
              </label>
              <input
                type={field.kind === "number" ? "number" : "text"}
                value={String(val ?? "")}
                required={field.required}
                placeholder={field.placeholder}
                onChange={(e) =>
                  setValues((prev) => ({
                    ...prev,
                    [field.name]:
                      field.kind === "number"
                        ? Number(e.target.value)
                        : e.target.value,
                  }))
                }
                className="ui-input w-full"
              />
              {field.description && (
                <p className="text-[11.5px] text-[var(--fg-subtle)]">
                  {field.description}
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="mt-3.5 flex justify-end">
        <Button type="submit" variant="primary" size="sm" disabled={busy}>
          {block.submitLabel ?? t("common.confirm")}
        </Button>
      </div>
    </form>
  );
}

export function PluginDeclarativeBlocks({
  blocks,
  actionBusyKey,
  pageId,
  compact = false,
  inDetail = false,
  workspaceCwd,
  selectedIds,
  onToggleSelectId,
  onSelectItem,
  onOpenFile,
  onTriggerAction,
  onSubmitForm,
}: {
  readonly blocks: readonly PluginViewBlock[];
  readonly actionBusyKey: string | null;
  readonly pageId: string;
  readonly compact?: boolean;
  readonly inDetail?: boolean;
  readonly workspaceCwd?: string;
  readonly selectedIds?: ReadonlySet<string>;
  readonly onToggleSelectId?: (itemId: string) => void;
  readonly onSelectItem?: (itemId: string) => void;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly onTriggerAction: (action: PluginAction) => void;
  readonly onSubmitForm: (actionId: string, values: Record<string, unknown>) => void;
}) {
  const { t } = useTranslation();
  // Selection is implicit: any checked row puts the list into selection mode.
  const selectionMode = Boolean(selectedIds && selectedIds.size > 0);

  const isActionBusy = (action: PluginAction) =>
    actionBusyKey ===
      buildPluginActionBusyKey(pageId, action.id, action.payload) ||
    actionBusyKey === `${pageId}:${action.id}`;

  return (
    <div className={inDetail ? "space-y-4" : compact ? "space-y-3.5" : "space-y-4"}>
      {blocks.map((block, idx) => {
        if (block.type === "stats") {
          return (
            <div
              key={`stats-${idx}`}
              className={cn(
                "grid gap-2",
                compact ? "grid-cols-2" : "grid-cols-2 sm:grid-cols-4",
              )}
            >
              {block.items.map((stat, sIdx) => (
                <div
                  key={`${stat.label}-${sIdx}`}
                  className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-3 py-2.5"
                >
                  <div className="text-[11.5px] text-[var(--fg-subtle)]">
                    {stat.label}
                  </div>
                  <div className="mt-1 text-[17px] font-medium tracking-[-0.02em] text-[var(--fg)] tabular-nums">
                    {stat.value}
                  </div>
                  {stat.hint && (
                    <div className="mt-0.5 text-[11px] text-[var(--fg-subtle)]">
                      {stat.hint}
                    </div>
                  )}
                </div>
              ))}
            </div>
          );
        }

        if (block.type === "notice") {
          return (
            <div
              key={`notice-${idx}`}
              className={cn(
                "flex flex-wrap items-center justify-between gap-3 rounded-[10px] border px-3.5 py-2.5 text-[12.5px]",
                toneNoticeClass(block.tone),
              )}
            >
              <div className="min-w-0 flex-1">
                {block.title && (
                  <div className="font-medium text-[var(--fg)]">
                    {block.title}
                  </div>
                )}
                <div className="text-[var(--fg-muted)]">{block.message}</div>
              </div>
              {block.actions && block.actions.length > 0 && (
                <div className="flex shrink-0 items-center gap-1.5">
                  {block.actions.map((action) => (
                    <ActionButton
                      key={action.id}
                      action={action}
                      busy={isActionBusy(action)}
                      onTrigger={onTriggerAction}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        }

        if (block.type === "list") {
          const parsedHeading = block.title
            ? splitSectionTitle(block.title)
            : null;
          const isSelectableList = Boolean(
            block.selectable && block.items.length > 0 && onToggleSelectId,
          );
          return (
            <section key={`list-${idx}`} className="space-y-1.5">
              {parsedHeading && (
                <div className="flex h-5 items-center gap-1.5 px-0.5">
                  <h3 className="text-[11.5px] font-medium tracking-[-0.005em] text-[var(--fg-muted)]">
                    {parsedHeading.heading}
                  </h3>
                  {parsedHeading.count !== null && (
                    <span className="font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                      {parsedHeading.count}
                    </span>
                  )}
                </div>
              )}
              {block.items.length === 0 ? (
                <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-6 text-center text-[12.5px] text-[var(--fg-subtle)]">
                  {block.emptyMessage ?? t("pluginApps.noItems")}
                </div>
              ) : (
                <div className="divide-y divide-[var(--border)] overflow-hidden rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]">
                  {block.items.map((item: PluginListItem) => {
                    const canSelect =
                      isSelectableList && item.selectable !== false;
                    // While a selection exists, a row click toggles it instead of opening detail.
                    const itemSelectable = canSelect && selectionMode;
                    const isChecked =
                      canSelect && Boolean(selectedIds?.has(item.id));
                    const hasDetail =
                      !itemSelectable &&
                      itemHasDetail(item) &&
                      Boolean(onSelectItem);
                    const hasStructuredNumber = Boolean(item.numberBadge);
                    const hasSecondLine = Boolean(
                      (hasStructuredNumber &&
                        item.badges &&
                        item.badges.length > 0) ||
                        item.subtitle ||
                        item.meta ||
                        (item.commentCount && item.commentCount > 0) ||
                        item.description,
                    );
                    const hasGlyph = Boolean(
                      item.statusIcon || item.statusTone,
                    );

                    const itemContent = (
                      <div className="flex items-start gap-2">
                        {(hasGlyph || canSelect) && (
                          // One fixed 15px leading slot: the status glyph, cross-faded with a
                          // checkbox on row hover / while selecting. Never changes row width.
                          <span className="relative mt-[2px] flex size-[15px] shrink-0 items-center justify-center">
                            {hasGlyph && (
                              <span
                                className={cn(
                                  "flex items-center justify-center transition-opacity duration-[120ms]",
                                  canSelect &&
                                    (selectionMode
                                      ? "opacity-0"
                                      : "touch-conceal group-hover/row:opacity-0"),
                                )}
                                {...(item.statusLabel
                                  ? { title: item.statusLabel, "aria-label": item.statusLabel }
                                  : {})}
                              >
                                <ItemStatusGlyph
                                  statusIcon={item.statusIcon}
                                  statusTone={item.statusTone}
                                  statusPulse={item.statusPulse}
                                />
                              </span>
                            )}
                            {canSelect && (
                              <span
                                role="checkbox"
                                aria-checked={isChecked}
                                aria-label={item.title}
                                tabIndex={0}
                                data-testid={`plugin-list-select-${item.id}`}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onToggleSelectId?.(item.id);
                                }}
                                onKeyDown={(e) => {
                                  if (e.key === " " || e.key === "Enter") {
                                    e.preventDefault();
                                    e.stopPropagation();
                                    onToggleSelectId?.(item.id);
                                  }
                                }}
                                className={cn(
                                  "absolute inset-0 flex cursor-pointer items-center justify-center rounded-[4px] border transition-[opacity,background-color,border-color] duration-[120ms] focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]",
                                  isChecked
                                    ? "border-[var(--brand)] bg-[var(--brand)] text-[var(--brand-fg)]"
                                    : "border-[var(--border-strong)] bg-[var(--bg)] text-transparent",
                                  selectionMode || !hasGlyph
                                    ? "opacity-100"
                                    : "touch-reveal opacity-0 group-hover/row:opacity-100",
                                )}
                              >
                                <Check className="size-2.5" strokeWidth={2.4} />
                              </span>
                            )}
                          </span>
                        )}
                        <div className="min-w-0 flex-1">
                          <div className="flex min-w-0 items-baseline gap-x-1.5">
                            {item.numberBadge && (
                              <span className="shrink-0 font-mono text-[11.5px] text-[var(--fg-subtle)] tabular-nums">
                                {item.numberBadge}
                              </span>
                            )}
                            <span className="min-w-0 flex-1 truncate text-[13px] font-medium leading-[19px] tracking-[-0.01em] text-[var(--fg)]">
                              {item.title}
                            </span>
                            {!hasStructuredNumber &&
                              item.badges?.map((badge, bIdx) => (
                                <BadgePill
                                  key={`${badge.label}-${bIdx}`}
                                  badge={badge}
                                />
                              ))}
                          </div>

                          {hasSecondLine && (
                            <div className="mt-0.5 space-y-1">
                              {(Boolean(
                                hasStructuredNumber && item.badges?.length,
                              ) ||
                                Boolean(item.subtitle) ||
                                Boolean(item.meta) ||
                                Boolean(
                                  item.commentCount && item.commentCount > 0,
                                )) && (
                                <div className="flex min-w-0 items-center gap-x-1.5 overflow-hidden whitespace-nowrap text-[11.5px] leading-[18px] text-[var(--fg-subtle)]">
                                  {hasStructuredNumber &&
                                    item.badges?.map((badge, bIdx) => (
                                      <BadgePill
                                        key={`${badge.label}-${bIdx}`}
                                        badge={badge}
                                      />
                                    ))}
                                  {item.commentCount !== undefined &&
                                    item.commentCount > 0 && (
                                      <span className="inline-flex shrink-0 items-center gap-1 text-[var(--fg-subtle)] tabular-nums">
                                        <MessageSquare
                                          className="size-3 shrink-0"
                                          strokeWidth={1.55}
                                        />
                                        <span>{item.commentCount}</span>
                                      </span>
                                    )}
                                  {item.subtitle && (
                                    <span className="min-w-0 truncate text-[var(--fg-muted)]">
                                      {item.subtitle}
                                    </span>
                                  )}
                                  {item.meta && (
                                    <span className="min-w-0 truncate tabular-nums">
                                      {item.meta}
                                    </span>
                                  )}
                                </div>
                              )}
                              {item.description && (
                                <p className="line-clamp-2 text-[12px] leading-[17px] text-[var(--fg-subtle)]">
                                  {item.description}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );

                    const hasRightControls = Boolean(
                      !itemSelectable &&
                        ((!hasDetail && item.url) ||
                          (item.actions && item.actions.length > 0)),
                    );

                    return (
                      <div
                        key={item.id}
                        className={cn(
                          "group/row relative px-3 py-1.5 transition-colors duration-[120ms]",
                          isChecked
                            ? "bg-[color-mix(in_srgb,var(--brand)_6%,transparent)]"
                            : (hasDetail || itemSelectable) &&
                                "hover:bg-[var(--hover)]",
                        )}
                      >
                        <div className="flex items-center justify-between gap-2.5">
                          {itemSelectable ? (
                            <div
                              data-testid={`plugin-list-item-${item.id}`}
                              onClick={() => onToggleSelectId?.(item.id)}
                              className="min-w-0 flex-1 cursor-pointer text-left"
                            >
                              {itemContent}
                            </div>
                          ) : hasDetail ? (
                            <div
                              role="button"
                              tabIndex={0}
                              data-testid={`plugin-list-item-${item.id}`}
                              onClick={() => onSelectItem?.(item.id)}
                              onKeyDown={(e) => {
                                if (e.target !== e.currentTarget) return;
                                if (e.key === "Enter" || e.key === " ") {
                                  e.preventDefault();
                                  onSelectItem?.(item.id);
                                }
                              }}
                              className="min-w-0 flex-1 cursor-pointer rounded-[6px] text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-soft)]"
                            >
                              {itemContent}
                            </div>
                          ) : (
                            <div className="min-w-0 flex-1">{itemContent}</div>
                          )}

                          {hasRightControls && (
                            // Pointer devices: actions float over the row's right edge on hover/focus
                            // so the title keeps the full row width (opacity only, no layout shift).
                            // Touch devices: actions stay inline and visible.
                            <div
                              className={cn(
                                "flex shrink-0 items-center gap-0.5",
                                "[@media(hover:hover)]:absolute [@media(hover:hover)]:inset-y-0 [@media(hover:hover)]:right-0 [@media(hover:hover)]:pl-8 [@media(hover:hover)]:pr-3",
                                "[@media(hover:hover)]:[background:linear-gradient(to_right,transparent,var(--hover)_28px),linear-gradient(to_right,transparent,var(--surface-raised)_28px)]",
                                "touch-reveal pointer-events-none opacity-0 transition-opacity duration-[120ms]",
                                "group-hover/row:pointer-events-auto group-hover/row:opacity-100",
                                "focus-within:pointer-events-auto focus-within:opacity-100",
                              )}
                            >
                              {!hasDetail && item.url && (
                                <IconButton
                                  small
                                  label={t("pluginApps.openExternal")}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    void openExternalUrl(item.url!);
                                  }}
                                >
                                  <ExternalLink
                                    className="size-3.5"
                                    strokeWidth={1.5}
                                  />
                                </IconButton>
                              )}
                              {item.actions?.map((action) =>
                                action.icon && action.variant !== "primary" ? (
                                  <ActionButton
                                    key={action.id}
                                    action={{ ...action, iconOnly: true }}
                                    busy={isActionBusy(action)}
                                    onTrigger={onTriggerAction}
                                  />
                                ) : (
                                  <ActionButton
                                    key={action.id}
                                    action={action}
                                    busy={isActionBusy(action)}
                                    onTrigger={onTriggerAction}
                                  />
                                ),
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        }

        if (block.type === "table") {
          return (
            <section key={`table-${idx}`} className="space-y-2">
              {block.title && (
                <h3 className="px-0.5 text-[12px] font-medium text-[var(--fg-muted)]">
                  {block.title}
                </h3>
              )}
              <div className="overflow-x-auto rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]">
                <table className="w-full border-collapse text-left text-[12.5px]">
                  <thead>
                    <tr className="border-b border-[var(--border)] text-[11.5px] text-[var(--fg-subtle)]">
                      {block.columns.map((col) => (
                        <th
                          key={col.key}
                          className={cn(
                            "px-3 py-2 font-medium",
                            col.align === "right" && "text-right",
                          )}
                        >
                          {col.label}
                        </th>
                      ))}
                      <th className="px-3 py-2 text-right font-medium" />
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border)]">
                    {block.rows.length === 0 ? (
                      <tr>
                        <td
                          colSpan={block.columns.length + 1}
                          className="px-3 py-5 text-center text-[var(--fg-subtle)]"
                        >
                          {block.emptyMessage ?? t("pluginApps.noItems")}
                        </td>
                      </tr>
                    ) : (
                      block.rows.map((row) => (
                        <tr key={row.id}>
                          {block.columns.map((col) => (
                            <td
                              key={col.key}
                              className={cn(
                                "px-3 py-2 text-[var(--fg)]",
                                col.align === "right" && "text-right",
                              )}
                            >
                              {String(row.cells[col.key] ?? "")}
                            </td>
                          ))}
                          <td className="px-3 py-2 text-right">
                            <div className="inline-flex items-center gap-1.5">
                              {row.actions?.map((action) => (
                                <ActionButton
                                  key={action.id}
                                  action={action}
                                  busy={isActionBusy(action)}
                                  onTrigger={onTriggerAction}
                                />
                              ))}
                            </div>
                          </td>
                        </tr>
                      ))
                    )}
                  </tbody>
                </table>
              </div>
            </section>
          );
        }

        if (block.type === "key-value") {
          if (inDetail) {
            return (
              <div
                key={`kv-${idx}`}
                className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-[8px] border border-[var(--border)] bg-[var(--surface)] px-3 py-2 text-[12px]"
              >
                {block.title && (
                  <span className="font-medium text-[var(--fg-muted)]">
                    {block.title}
                  </span>
                )}
                {block.entries.map((entry, eIdx) => (
                  <span
                    key={`${entry.label}-${eIdx}`}
                    className="inline-flex items-center gap-1.5"
                  >
                    <span className="text-[var(--fg-subtle)]">
                      {entry.label}
                    </span>
                    {entry.url ? (
                      <button
                        type="button"
                        onClick={() => void openExternalUrl(entry.url!)}
                        className={cn(
                          "inline-flex cursor-pointer items-center gap-1 text-[var(--brand)] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)] rounded-[4px]",
                          entry.mono
                            ? "font-mono text-[11.5px]"
                            : "font-medium",
                        )}
                      >
                        <span>{entry.value}</span>
                        <ExternalLink className="size-3 shrink-0 opacity-80" strokeWidth={1.5} />
                      </button>
                    ) : (
                      <span
                        className={cn(
                          "text-[var(--fg)]",
                          entry.mono
                            ? "font-mono text-[11.5px]"
                            : "font-medium",
                        )}
                      >
                        {entry.value}
                      </span>
                    )}
                  </span>
                ))}
              </div>
            );
          }
          return (
            <section key={`kv-${idx}`} className="space-y-1.5">
              {block.title && (
                <h3 className="px-0.5 text-[12px] font-medium text-[var(--fg-muted)]">
                  {block.title}
                </h3>
              )}
              <div className="divide-y divide-[var(--border)] rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)]">
                {block.entries.map((entry, eIdx) => (
                  <div
                    key={`${entry.label}-${eIdx}`}
                    className="flex items-center justify-between gap-4 px-3.5 py-2 text-[12.5px]"
                  >
                    <span className="shrink-0 text-[var(--fg-muted)]">{entry.label}</span>
                    {entry.url ? (
                      <button
                        type="button"
                        onClick={() => void openExternalUrl(entry.url!)}
                        className={cn(
                          "inline-flex min-w-0 cursor-pointer items-center gap-1 text-right text-[var(--brand)] hover:underline",
                          entry.mono && "font-mono text-[12px]",
                        )}
                      >
                        <span className="min-w-0 [overflow-wrap:anywhere]">{entry.value}</span>
                        <ExternalLink className="size-3 shrink-0 opacity-80" strokeWidth={1.5} />
                      </button>
                    ) : (
                      <span
                        className={cn(
                          "min-w-0 text-right text-[var(--fg)] [overflow-wrap:anywhere]",
                          entry.mono && "font-mono text-[12px]",
                        )}
                      >
                        {entry.value}
                      </span>
                    )}
                  </div>
                ))}
              </div>
            </section>
          );
        }

        if (block.type === "markdown") {
          const trimmed = block.content.trim();
          if (inDetail) {
            return (
              <div
                key={`md-${idx}`}
                className="text-[13.5px] leading-[22px] text-[var(--fg)] select-text"
              >
                {block.title && (
                  <div className="mb-1.5 text-[11.5px] font-medium text-[var(--fg-subtle)]">
                    {block.title}
                  </div>
                )}
                {trimmed ? (
                  <MarkdownContent
                    content={trimmed}
                    cwd={workspaceCwd}
                    onOpenFile={onOpenFile}
                    enableShellActions
                    inlineShellOutput
                  />
                ) : (
                  <p className="py-2 text-[12.5px] text-[var(--fg-subtle)]">
                    {block.emptyMessage ?? t("pluginApps.emptyDescription")}
                  </p>
                )}
              </div>
            );
          }
          return (
            <section key={`md-${idx}`} className="space-y-1.5">
              {block.title && (
                <h3 className="px-0.5 text-[12px] font-medium text-[var(--fg-muted)]">
                  {block.title}
                </h3>
              )}
              <div className="rounded-[10px] border border-[var(--border)] bg-[var(--surface-raised)] px-4 py-3 text-[13px]">
                {trimmed ? (
                  <MarkdownContent
                    content={trimmed}
                    cwd={workspaceCwd}
                    onOpenFile={onOpenFile}
                    enableShellActions
                    inlineShellOutput
                  />
                ) : (
                  <p className="text-[12.5px] text-[var(--fg-subtle)]">
                    {block.emptyMessage ?? t("pluginApps.emptyDescription")}
                  </p>
                )}
              </div>
            </section>
          );
        }

        if (block.type === "command") {
          const trimmed = block.command.trim();
          if (!trimmed) return null;
          return (
            <ShellCommandBlock
              key={`cmd-${idx}`}
              command={trimmed}
              lang={block.lang}
              title={block.title}
              description={block.description}
              cwd={block.cwd ?? workspaceCwd}
            />
          );
        }

        if (block.type === "comments") {
          return (
            <section
              key={`comments-${idx}`}
              className="border-t border-[var(--border)] pt-4"
            >
              <div className="mb-2 flex items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-[12px] font-medium text-[var(--fg-muted)]">
                  <MessageSquare
                    className="size-3.5 text-[var(--fg-subtle)]"
                    strokeWidth={1.5}
                  />
                  <span>
                    {block.title ?? t("pluginApps.commentsSection")}
                  </span>
                </div>
                {block.actions && block.actions.length > 0 && (
                  <div className="flex items-center gap-1">
                    {block.actions.map((action) => (
                      <ActionButton
                        key={`comment-act-${action.id}`}
                        action={action}
                        busy={isActionBusy(action)}
                        onTrigger={onTriggerAction}
                      />
                    ))}
                  </div>
                )}
              </div>

              {block.items.length === 0 ? (
                <div className="flex items-center gap-2 py-3 text-[12px] text-[var(--fg-subtle)]">
                  {block.loading && (
                    <RefreshCw
                      className="size-3.5 shrink-0 status-arc-spin"
                      strokeWidth={1.5}
                    />
                  )}
                  <span>
                    {block.emptyMessage ?? t("pluginApps.noComments")}
                  </span>
                </div>
              ) : (
                <div className="divide-y divide-[var(--border)]">
                  {block.items.map((comment: PluginCommentItem) => (
                    <article
                      key={comment.id}
                      className="py-3.5 first:pt-1.5 last:pb-1"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex min-w-0 items-center gap-2">
                          <span
                            aria-hidden="true"
                            className="inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-[var(--surface)] text-[10.5px] font-medium text-[var(--fg-muted)]"
                          >
                            {commentAuthorInitial(comment.author)}
                          </span>
                          <span className="truncate text-[12.5px] font-medium text-[var(--fg)]">
                            {comment.author}
                          </span>
                          {comment.badge && (
                            <span className="inline-flex h-[17px] shrink-0 items-center rounded-[4px] bg-[var(--surface)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--fg-subtle)]">
                              {comment.badge}
                            </span>
                          )}
                          {comment.timestamp && (
                            <span className="shrink-0 text-[11px] text-[var(--fg-subtle)] tabular-nums">
                              {comment.timestamp}
                            </span>
                          )}
                        </div>
                        {comment.url && (
                          <IconButton
                            small
                            label={t("pluginApps.openInBrowser")}
                            onClick={() => void openExternalUrl(comment.url!)}
                          >
                            <ExternalLink
                              className="size-3"
                              strokeWidth={1.55}
                            />
                          </IconButton>
                        )}
                      </div>
                      <div className="mt-1.5 pl-7 text-[13px] leading-[21px] text-[var(--fg)] select-text">
                        {comment.body.trim() ? (
                          <MarkdownContent
                            content={comment.body}
                            cwd={workspaceCwd}
                            onOpenFile={onOpenFile}
                          />
                        ) : (
                          <span className="text-[12px] text-[var(--fg-subtle)]">
                            {t("pluginApps.emptyDescription")}
                          </span>
                        )}
                      </div>
                    </article>
                  ))}
                </div>
              )}
            </section>
          );
        }

        if (block.type === "form") {
          return (
            <DeclarativeFormBlock
              key={block.id}
              block={block}
              busy={actionBusyKey === `${pageId}:${block.submitActionId}`}
              onSubmit={onSubmitForm}
            />
          );
        }

        if (block.type === "empty") {
          return (
            <div
              key={`empty-${idx}`}
              className="flex flex-col items-center justify-center rounded-[12px] border border-[var(--border)] bg-[var(--surface-raised)] px-6 py-10 text-center shadow-[var(--shadow-card)]"
            >
              <span className="flex size-8 items-center justify-center rounded-[8px] bg-[var(--surface)] text-[var(--fg-muted)]">
                <PluginAppIcon name={block.icon} className="size-4" />
              </span>
              <div className="mt-2.5 text-[13px] font-medium text-[var(--fg)]">
                {block.title}
              </div>
              {block.description && (
                <p className="mt-1 max-w-[360px] text-[12px] text-[var(--fg-muted)]">
                  {block.description}
                </p>
              )}
              {block.actions && block.actions.length > 0 && (
                <div className="mt-3.5 flex items-center gap-2">
                  {block.actions.map((action) => (
                    <ActionButton
                      key={action.id}
                      action={action}
                      busy={isActionBusy(action)}
                      onTrigger={onTriggerAction}
                    />
                  ))}
                </div>
              )}
            </div>
          );
        }

        return null;
      })}
    </div>
  );
}
