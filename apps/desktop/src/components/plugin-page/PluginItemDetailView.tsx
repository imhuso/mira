import type { PluginAction, PluginListItem } from "@mira/ui-api";
import { Tooltip } from "../ui/tooltip.tsx";
import { ArrowLeft, ChevronDown, ChevronUp, ExternalLink } from "lucide-react";
import { useEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "../../lib/cn.ts";
import {
  warmWorkspaceFileIndex,
  type OpenFileRequest,
} from "../../lib/diff-parser.ts";
import {
  formatKeybindingDisplay,
  matchesKeybindingEvent,
} from "../../lib/keybindings.ts";
import { openExternalUrl } from "../../lib/project-actions.ts";
import { useKeybindingsStore } from "../../store/keybindings-store.ts";
import { buildPluginActionBusyKey } from "../../store/plugin-apps-store.ts";
import { IconButton } from "../ui/icon-button.tsx";
import { PluginDeclarativeBlocks } from "./PluginDeclarativeBlocks.tsx";
import {
  ActionButton,
  BadgePill,
  StatusPill,
} from "./plugin-page-primitives.tsx";

export interface PluginItemDetailViewProps {
  readonly item: PluginListItem;
  readonly itemIndex: number;
  readonly totalItems: number;
  readonly pageId: string;
  readonly compact?: boolean;
  readonly hasModalOpen?: boolean;
  readonly workspaceCwd?: string;
  readonly actionBusyKey: string | null;
  readonly onBack: () => void;
  readonly onNavigateOffset: (delta: -1 | 1) => void;
  readonly onOpenFile?: (req: OpenFileRequest) => void;
  readonly onTriggerAction: (action: PluginAction) => void;
  readonly onSubmitForm: (
    actionId: string,
    values: Record<string, unknown>,
  ) => void;
}

export function PluginItemDetailView({
  item,
  itemIndex,
  totalItems,
  pageId,
  compact = false,
  hasModalOpen = false,
  workspaceCwd,
  actionBusyKey,
  onBack,
  onNavigateOffset,
  onOpenFile,
  onTriggerAction,
  onSubmitForm,
}: PluginItemDetailViewProps) {
  const { t } = useTranslation();
  const quickStartShortcut = useKeybindingsStore(
    (s) => s.bindings.quickStartWork,
  );
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const autoHydratedIdsRef = useRef<Set<string>>(new Set());

  // Scroll reading pane to top whenever switching to another item.
  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 });
  }, [item.id]);

  // Warm Core's O(1) workspace file index once per workspace so clicking any
  // file chip in the issue opens instantaneously.
  useEffect(() => {
    if (workspaceCwd) {
      warmWorkspaceFileIndex(workspaceCwd);
    }
  }, [workspaceCwd]);

  // Automatically hydrate lazy item details (e.g. GitHub issue comments) once per item.
  useEffect(() => {
    const autoAct = item.onSelectAction;
    if (!autoAct) return;
    const key = `${pageId}:${item.id}:${autoAct.id}`;
    if (autoHydratedIdsRef.current.has(key)) return;
    autoHydratedIdsRef.current.add(key);
    onTriggerAction(autoAct);
  }, [item.id, item.onSelectAction, onTriggerAction, pageId]);

  // Keyboard navigation: Esc returns to list; Alt+Up / Alt+Down steps between items.
  useEffect(() => {
    if (hasModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const inEditable = Boolean(
        target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.isContentEditable),
      );
      if (e.key === "Escape" && !inEditable) {
        e.preventDefault();
        e.stopPropagation();
        onBack();
        return;
      }
      if (e.altKey && e.key === "ArrowUp" && totalItems > 1 && itemIndex > 0) {
        e.preventDefault();
        onNavigateOffset(-1);
        return;
      }
      if (
        e.altKey &&
        e.key === "ArrowDown" &&
        totalItems > 1 &&
        itemIndex < totalItems - 1
      ) {
        e.preventDefault();
        onNavigateOffset(1);
        return;
      }
      if (!inEditable && matchesKeybindingEvent(e, quickStartShortcut)) {
        const primary =
          (item.detailActions ?? item.actions ?? []).find(
            (a) => !a.disabled && a.variant === "primary",
          ) ??
          (item.detailActions ?? item.actions ?? []).find(
            (a) => !a.disabled && !a.iconOnly,
          );
        if (primary) {
          e.preventDefault();
          e.stopPropagation();
          onTriggerAction(primary);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [
    hasModalOpen,
    item.actions,
    item.detailActions,
    itemIndex,
    onBack,
    onNavigateOffset,
    onTriggerAction,
    quickStartShortcut,
    totalItems,
  ]);

  const rawActions = item.detailActions ?? item.actions ?? [];
  const { iconActions, buttonActions } = useMemo(() => {
    const icons: PluginAction[] = [];
    const buttons: PluginAction[] = [];
    for (const act of rawActions) {
      if (act.iconOnly && act.icon) {
        icons.push(act);
      } else {
        buttons.push(act);
      }
    }
    return { iconActions: icons, buttonActions: buttons };
  }, [rawActions]);

  const isActionBusy = (action: PluginAction) =>
    actionBusyKey ===
      buildPluginActionBusyKey(pageId, action.id, action.payload) ||
    actionBusyKey === `${pageId}:${action.id}`;

  const headerBadges = item.detailBadges ?? item.badges;
  const headerSubtitle = item.detailSubtitle ?? item.subtitle ?? item.meta;

  return (
    <div
      data-testid="plugin-item-detail-view"
      className="ui-fade-in flex min-h-0 flex-1 flex-col overflow-hidden bg-[var(--bg)]"
    >
      {/* Pinned 36px navigation & workflow bar matching Inspector subbars */}
      <div className="@container/detailbar flex h-9 shrink-0 items-center justify-between gap-2 border-b border-[var(--border)] bg-[var(--bg-sidebar)] px-3">
        <div className="flex min-w-0 items-center gap-1.5">
          <Tooltip content={t("pluginApps.backToList")} side="bottom">
            <button
              type="button"
              data-testid="plugin-detail-back"
              aria-label={t("pluginApps.backToList")}
              onClick={onBack}
              className="-ml-1 inline-flex h-7 shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap rounded-[7px] px-2 text-[12px] font-medium text-[var(--fg-muted)] transition-colors duration-[120ms] hover:bg-[var(--hover)] hover:text-[var(--fg)] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[var(--accent-ring)]"
            >
              <ArrowLeft className="size-3.5 shrink-0" strokeWidth={1.65} />
              <span className="hidden @[30rem]/detailbar:inline">
                {t("pluginApps.backToList")}
              </span>
            </button>
          </Tooltip>

          {totalItems > 1 && itemIndex >= 0 && (
            <>
              <span
                aria-hidden="true"
                className="h-3.5 w-px bg-[var(--border)]"
              />
              <div className="flex items-center gap-0.5">
                <IconButton
                  small
                  label={t("pluginApps.prevItem")}
                  shortcut={formatKeybindingDisplay("Alt+↑")}
                  disabled={itemIndex <= 0}
                  onClick={() => onNavigateOffset(-1)}
                >
                  <ChevronUp className="size-3.5" strokeWidth={1.65} />
                </IconButton>
                <span className="px-1 font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums select-none">
                  {itemIndex + 1}/{totalItems}
                </span>
                <IconButton
                  small
                  label={t("pluginApps.nextItem")}
                  shortcut={formatKeybindingDisplay("Alt+↓")}
                  disabled={itemIndex >= totalItems - 1}
                  onClick={() => onNavigateOffset(1)}
                >
                  <ChevronDown className="size-3.5" strokeWidth={1.65} />
                </IconButton>
              </div>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1">
          {iconActions.map((action) => (
            <ActionButton
              key={`detail-icon-${action.id}`}
              action={action}
              busy={isActionBusy(action)}
              onTrigger={onTriggerAction}
            />
          ))}
          {item.url && (
            <IconButton
              small
              label={t("pluginApps.openInBrowser")}
              onClick={() => void openExternalUrl(item.url!)}
            >
              <ExternalLink className="size-3.5" strokeWidth={1.55} />
            </IconButton>
          )}
          {buttonActions.map((action) => (
            <ActionButton
              key={`detail-btn-${action.id}`}
              action={
                action.variant === "primary" && !action.tooltip
                  ? {
                      ...action,
                      tooltip: `${action.label} (${formatKeybindingDisplay(quickStartShortcut)})`,
                    }
                  : action
              }
              busy={isActionBusy(action)}
              onTrigger={onTriggerAction}
            />
          ))}
        </div>
      </div>

      {/* Scrollable clean reading canvas (zero Box-in-Box) */}
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto">
        <div
          className={cn(
            "mx-auto w-full",
            compact ? "px-4 py-4" : "max-w-[780px] px-6 py-5",
          )}
        >
          {/* Editorial issue header */}
          <header className="border-b border-[var(--border)] pb-3.5">
            <div className="flex flex-wrap items-center gap-2">
              {item.statusLabel ? (
                <StatusPill
                  label={item.statusLabel}
                  statusIcon={item.statusIcon}
                  statusTone={item.statusTone}
                  statusPulse={item.statusPulse}
                />
              ) : item.numberBadge ? (
                <span className="font-mono text-[12px] text-[var(--fg-subtle)] tabular-nums">
                  {item.numberBadge}
                </span>
              ) : null}

              {headerSubtitle && (
                <span className="min-w-0 truncate font-mono text-[11px] text-[var(--fg-subtle)] tabular-nums">
                  {headerSubtitle}
                </span>
              )}
            </div>

            <h2 className="mt-2 text-[15px] font-medium leading-[22px] tracking-[-0.014em] text-[var(--fg)] select-text">
              {item.title}
            </h2>

            {headerBadges && headerBadges.length > 0 && (
              <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                {headerBadges.map((badge, bIdx) => (
                  <BadgePill key={`${badge.label}-${bIdx}`} badge={badge} />
                ))}
              </div>
            )}
          </header>

          {/* Body & discussion blocks */}
          {item.detail && item.detail.length > 0 && (
            <div className="pt-4">
              <PluginDeclarativeBlocks
                blocks={item.detail}
                actionBusyKey={actionBusyKey}
                pageId={pageId}
                compact={compact}
                inDetail
                workspaceCwd={workspaceCwd}
                onOpenFile={onOpenFile}
                onTriggerAction={onTriggerAction}
                onSubmitForm={onSubmitForm}
              />
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
