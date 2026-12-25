import { copyText } from "../../lib/clipboard.ts";
import type { OpenInTargetInfo } from "@mira/ui-api";
import { Check, Copy, Folder, GitFork } from "lucide-react";
import { Fragment, useState } from "react";
import { useTranslation } from "react-i18next";
import { formatCompactPath } from "../../store/projects-store.ts";
import { toast } from "../../store/toast-store.ts";
import {
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSeparator,
  ContextMenuSubContent,
} from "../ui/context-menu.tsx";
import {
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSubContent,
} from "../ui/dropdown-menu.tsx";
import { FileTypeIcon } from "../ui/file-type-icon.tsx";
import { Tooltip } from "../ui/tooltip.tsx";
import {
  getOpenInCategoryLabel,
  getOpenInTargetLabel,
  groupOpenInTargets,
  OpenInAppIcon,
  type OpenInTargetKind,
} from "./OpenInAppIcon.tsx";

export interface OpenInMenuContentProps {
  readonly resolvedPath: string;
  readonly targetKind: OpenInTargetKind;
  readonly line?: number | undefined;
  readonly worktreeBranch?: string | undefined;
  readonly targets: readonly OpenInTargetInfo[];
  readonly activeAppId?: string | undefined;
  readonly align?: "start" | "center" | "end";
  readonly showCopyPath?: boolean;
  readonly onSelectTarget: (target: OpenInTargetInfo) => void;
}

export function OpenInDropdownContent({
  resolvedPath,
  targetKind,
  line,
  worktreeBranch,
  targets,
  activeAppId,
  align = "end",
  showCopyPath = true,
  onSelectTarget,
}: OpenInMenuContentProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const grouped = groupOpenInTargets(targets, targetKind);
  const compactPath = formatCompactPath(resolvedPath, 34);
  const fileBaseName =
    resolvedPath.split(/[\\/]/).filter(Boolean).pop() ?? compactPath;

  const contextHeaderLabel =
    targetKind === "worktree"
      ? worktreeBranch
        ? worktreeBranch
        : t("openIn.worktreeContext")
      : targetKind === "file"
        ? line !== undefined && line >= 1
          ? `${fileBaseName}:${line}`
          : fileBaseName
        : t("openIn.projectContext");

  const handleCopyPath = (e: React.MouseEvent) => {
    e.stopPropagation();
    void copyText(resolvedPath)
      .then(() => {
        setCopied(true);
        toast.success(t("common.copied"), {
          id: "clipboard-copy",
          durationMs: 1800,
        });
        setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <DropdownMenuContent
      align={align}
      sideOffset={6}
      className="w-[254px] max-h-[min(440px,calc(100vh-56px))] overflow-y-auto rounded-[12px] p-1.5"
    >
      {/* Recessed Context & Quick-Copy Header */}
      <div className="mb-1 rounded-[8px] border border-[var(--border)] bg-[color-mix(in_srgb,var(--surface)_60%,transparent)] px-2.5 py-2 select-none">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-1.5 text-[11.5px] font-medium text-[var(--fg)]">
            {targetKind === "worktree" ? (
              <span className="inline-flex h-[18px] shrink-0 items-center gap-1 rounded-[4px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium text-[var(--brand)]">
                <GitFork className="size-2.5 shrink-0" strokeWidth={1.75} />
                <span>{t("openIn.worktreeTag")}</span>
              </span>
            ) : targetKind === "file" ? (
              <FileTypeIcon path={resolvedPath} className="size-3.5 shrink-0" />
            ) : (
              <Folder
                className="size-3.5 shrink-0 text-[var(--fg-muted)]"
                strokeWidth={1.5}
              />
            )}
            <span
              className={
                targetKind === "worktree" || targetKind === "file"
                  ? "min-w-0 truncate font-mono text-[11.5px]"
                  : "min-w-0 truncate"
              }
            >
              {contextHeaderLabel}
            </span>
          </div>

          {showCopyPath && (
            <Tooltip content={t("sidebar.copyPath")} side="top">
              <button
                type="button"
                onClick={handleCopyPath}
                aria-label={t("sidebar.copyPath")}
                className="inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-[5px] text-[var(--fg-subtle)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-[var(--accent-ring)]"
              >
                {copied ? (
                  <Check
                    className="size-3 text-[var(--success)]"
                    strokeWidth={2}
                  />
                ) : (
                  <Copy className="size-3" strokeWidth={1.5} />
                )}
              </button>
            </Tooltip>
          )}
        </div>

        <Tooltip content={resolvedPath} side="bottom">
          <div className="mt-1 truncate font-mono text-[10.5px] leading-3.5 text-[var(--fg-subtle)]">
            {compactPath}
          </div>
        </Tooltip>
      </div>

      {grouped.map((group, groupIdx) => (
        <Fragment key={group.category}>
          {groupIdx > 0 && <DropdownMenuSeparator className="my-1" />}
          <DropdownMenuGroup>
            <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
              {getOpenInCategoryLabel(group.category, t)}
            </DropdownMenuLabel>
            {group.items.map((item) => {
              const isDefault = item.id === activeAppId;
              return (
                <DropdownMenuItem
                  key={item.id}
                  onSelect={() => onSelectTarget(item)}
                  className="h-[30px] gap-2.5 rounded-[7.5px] px-2"
                >
                  <OpenInAppIcon
                    appId={item.id}
                    category={item.category}
                    iconDataUrl={item.iconDataUrl}
                    className="size-4"
                  />
                  <span
                    className={
                      isDefault
                        ? "min-w-0 flex-1 truncate font-medium text-[var(--fg)]"
                        : "min-w-0 flex-1 truncate text-[var(--fg)]"
                    }
                  >
                    {getOpenInTargetLabel(item, t)}
                  </span>
                  {isDefault && (
                    <span className="inline-flex h-[18px] shrink-0 items-center rounded-[4px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--brand)]">
                      {t("openIn.defaultBadge")}
                    </span>
                  )}
                </DropdownMenuItem>
              );
            })}
          </DropdownMenuGroup>
        </Fragment>
      ))}
    </DropdownMenuContent>
  );
}

export function OpenInDropdownSubMenuBody({
  targets,
  targetKind,
  activeAppId,
  onSelectTarget,
}: {
  readonly targets: readonly OpenInTargetInfo[];
  readonly targetKind: OpenInTargetKind;
  readonly activeAppId?: string | undefined;
  readonly onSelectTarget: (target: OpenInTargetInfo) => void;
}) {
  const { t } = useTranslation();
  const grouped = groupOpenInTargets(targets, targetKind);

  return (
    <DropdownMenuSubContent className="w-[228px] max-h-80 overflow-y-auto rounded-[12px] p-1.5">
      {grouped.map((group, idx) => (
        <Fragment key={group.category}>
          {idx > 0 && <DropdownMenuSeparator className="my-1" />}
          <DropdownMenuLabel className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
            {getOpenInCategoryLabel(group.category, t)}
          </DropdownMenuLabel>
          {group.items.map((item) => {
            const isDefault = item.id === activeAppId;
            return (
              <DropdownMenuItem
                key={item.id}
                onSelect={() => onSelectTarget(item)}
                className="h-[30px] gap-2.5 rounded-[7.5px] px-2"
              >
                <OpenInAppIcon
                  appId={item.id}
                  category={item.category}
                  iconDataUrl={item.iconDataUrl}
                  className="size-4"
                />
                <span
                  className={
                    isDefault
                      ? "min-w-0 flex-1 truncate font-medium text-[var(--fg)]"
                      : "min-w-0 flex-1 truncate text-[var(--fg)]"
                  }
                >
                  {getOpenInTargetLabel(item, t)}
                </span>
                {isDefault && (
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-[4px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--brand)]">
                    {t("openIn.defaultBadge")}
                  </span>
                )}
              </DropdownMenuItem>
            );
          })}
        </Fragment>
      ))}
    </DropdownMenuSubContent>
  );
}

export function OpenInContextSubMenuBody({
  targets,
  targetKind,
  activeAppId,
  onSelectTarget,
}: {
  readonly targets: readonly OpenInTargetInfo[];
  readonly targetKind: OpenInTargetKind;
  readonly activeAppId?: string | undefined;
  readonly onSelectTarget: (target: OpenInTargetInfo) => void;
}) {
  const { t } = useTranslation();
  const grouped = groupOpenInTargets(targets, targetKind);

  return (
    <ContextMenuSubContent className="w-[228px] max-h-80 overflow-y-auto rounded-[12px] p-1.5">
      {grouped.map((group, idx) => (
        <Fragment key={group.category}>
          {idx > 0 && <ContextMenuSeparator className="my-1" />}
          <ContextMenuLabel className="px-2 pt-1 pb-0.5 text-[10.5px] font-medium tracking-[0.01em] text-[var(--fg-subtle)]">
            {getOpenInCategoryLabel(group.category, t)}
          </ContextMenuLabel>
          {group.items.map((item) => {
            const isDefault = item.id === activeAppId;
            return (
              <ContextMenuItem
                key={item.id}
                onSelect={() => onSelectTarget(item)}
                className="h-[30px] gap-2.5 rounded-[7.5px] px-2"
              >
                <OpenInAppIcon
                  appId={item.id}
                  category={item.category}
                  iconDataUrl={item.iconDataUrl}
                  className="size-4"
                />
                <span
                  className={
                    isDefault
                      ? "min-w-0 flex-1 truncate font-medium text-[var(--fg)]"
                      : "min-w-0 flex-1 truncate text-[var(--fg)]"
                  }
                >
                  {getOpenInTargetLabel(item, t)}
                </span>
                {isDefault && (
                  <span className="inline-flex h-[18px] shrink-0 items-center rounded-[4px] bg-[var(--brand-soft)] px-1.5 text-[10.5px] font-medium leading-none text-[var(--brand)]">
                    {t("openIn.defaultBadge")}
                  </span>
                )}
              </ContextMenuItem>
            );
          })}
        </Fragment>
      ))}
    </ContextMenuSubContent>
  );
}
